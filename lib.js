// Shared helpers for the main action (index.js) and the custom shell
// wrapper entry point (shell.js).

import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';

export const SSH_BASE_ARGS = [
  "-o", "StrictHostKeyChecking=no",
  "-o", "UserKnownHostsFile=/dev/null",
];

// Entries of the runner work dir that are never synced to the VM.
export const SYNC_EXCLUDES = ["_actions", "_PipelineMapping", "_temp"];

// Safely quote a value for POSIX shell assignment.
// Single-quoting is used; internal single-quotes are handled with the
// classic  '  →  '\''  technique.
export function shellQuote(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

// Rewrite a runner path under `work` to the corresponding VM path under `vmwork`.
export function toVMPath(value, work, vmwork) {
  if (!work || !vmwork || work === vmwork) return value;
  const workRegex = new RegExp(work.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  return value.replace(workRegex, vmwork);
}

// Build the script piped to `ssh <host> sh`: strict mode, GITHUB_*/CI/user env
// exports with runner paths rewritten to VM paths, creation of the GitHub
// command files, then the command itself.
export function buildSSHScript(cmd, sshConfig) {
  const work = sshConfig.work;
  const vmwork = sshConfig.vmwork;
  const userEnvNames = sshConfig.userEnvNames || [];

  let envExports = "";
  let githubCmdFilesSetup = "";

  // For Hurd, the work path differs from the host - rewrite GITHUB_* paths
  if (work && vmwork && work !== vmwork) {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GITHUB_') || key === 'CI') {
        const newVal = toVMPath(process.env[key] || "", work, vmwork);
        envExports += `export ${key}=${shellQuote(newVal)}\n`;
      }
    }
    // Also export user-specified env vars with path rewriting
    for (const key of userEnvNames) {
      if (key && !key.startsWith('GITHUB_') && key !== 'CI' && process.env[key] !== undefined) {
        const newVal = toVMPath(process.env[key] || "", work, vmwork);
        envExports += `export ${key}=${shellQuote(newVal)}\n`;
      }
    }

    githubCmdFilesSetup = [
      'for f in "${GITHUB_ENV:-}" "${GITHUB_OUTPUT:-}" "${GITHUB_PATH:-}" "${GITHUB_STATE:-}" "${GITHUB_STEP_SUMMARY:-}"; do',
      '  if [ -n "${f:-}" ]; then',
      '    mkdir -p "$(dirname "$f")"',
      '    : >> "$f"',
      '  fi',
      'done',
      'if [ -n "${GITHUB_EVENT_PATH:-}" ]; then',
      '  mkdir -p "$(dirname "$GITHUB_EVENT_PATH")"',
      '  if [ ! -e "$GITHUB_EVENT_PATH" ]; then',
      "    printf '{}' > \"$GITHUB_EVENT_PATH\"",
      '  fi',
      'fi',
      ''
    ].join('\n');
  }

  return "set -eu\n" + envExports + githubCmdFilesSetup + cmd;
}

// Run `ssh <host> sh` once, piping `input` to its stdin. Resolves with the
// exit code. If timeoutMs > 0 and ssh has not exited by then, it is killed
// (SIGTERM, then SIGKILL after a short grace) and the promise rejects.
// We spawn directly instead of using exec.exec() because @actions/exec
// ignores AbortSignal, so it cannot interrupt a wedged ssh session (one that
// prints its output but never tears down the channel), which would otherwise
// hang the job until the GitHub Actions 6h limit. (Ported from
// vmactions/freebsd-vm.)
export function runSSHOnce(sshHost, input, silent = false, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", [...SSH_BASE_ARGS, sshHost, "sh"], { stdio: ["pipe", "pipe", "pipe"] });
    let settled = false;
    let timedOut = false;
    let overallTimer = null;
    let killTimer = null;

    const cleanup = () => {
      if (overallTimer) clearTimeout(overallTimer);
      if (killTimer) clearTimeout(killTimer);
    };

    if (timeoutMs > 0) {
      overallTimer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGTERM"); } catch (e) { /* already gone */ }
        killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch (e) { /* already gone */ } }, 5000);
      }, timeoutMs);
    }

    child.stdout.on("data", (d) => { if (!silent) process.stdout.write(d); });
    child.stderr.on("data", (d) => { if (!silent) process.stderr.write(d); });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    // Once ssh exits, settle without waiting indefinitely for its output
    // pipes, which a leftover child process could keep open. After a timeout
    // kill, settle at once; otherwise allow up to DRAIN_MS for the remaining
    // output to arrive ('close'), as @actions/exec does.
    const DRAIN_MS = 10000;
    let drainTimer = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (drainTimer) clearTimeout(drainTimer);
      child.stdout.destroy();
      child.stderr.destroy();
      if (timedOut) {
        reject(new Error(`ssh timed out after ${timeoutMs}ms`));
      } else {
        resolve(code == null ? 1 : code);
      }
    };
    child.on("exit", (code) => {
      if (settled) return;
      cleanup();
      if (timedOut) {
        finish(code);
      } else {
        drainTimer = setTimeout(() => finish(code), DRAIN_MS);
      }
    });
    child.on("close", (code) => finish(code));

    // Feed the script to ssh stdin and close it so the remote sh sees EOF.
    child.stdin.on("error", () => { /* ignore EPIPE if ssh already exited */ });
    child.stdin.write(input);
    child.stdin.end();
  });
}

// options.timeoutMs: kill ssh if it has not finished after this many ms (0 = none).
// options.retries:   extra attempts on timeout / failure (0 = none).
// Use these only for short, idempotent internal commands: user-supplied
// prepare/run scripts can legitimately run for hours, so they keep the
// defaults (unbounded, no retry).
export async function execSSH(cmd, sshConfig, ignoreReturn = false, silent = false, options = {}) {
  core.info(`Exec SSH: ${cmd}`);

  const timeoutMs = options.timeoutMs || 0;
  const retries = Math.max(0, options.retries || 0);
  const input = Buffer.from(buildSSHScript(cmd, sshConfig));

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const code = await runSSHOnce(sshConfig.host, input, silent, timeoutMs);
      if (code === 0) {
        return;
      }
      lastErr = new Error(`ssh exited with code ${code}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < retries) {
      core.warning(`SSH ${lastErr && lastErr.message}, retrying (${attempt + 1}/${retries})...`);
    }
  }
  if (!ignoreReturn) {
    throw lastErr;
  }
}

// Bounds for the short housekeeping commands.
export const QUICK = { timeoutMs: 60000, retries: 2 };
export const QUICK_RM = { timeoutMs: 120000, retries: 2 };

export async function scpToVM(sshHost, work, vmwork, debug) {
  core.info(`==> Ensuring ${vmwork} exists...`);
  await execSSH(`mkdir -p ${vmwork}`, { host: sshHost, work, vmwork }, false, false, QUICK);

  core.info(`==> Uploading files via scp (excluding ${SYNC_EXCLUDES.join(', ')})...`);

  const items = await fs.promises.readdir(work, { withFileTypes: true });
  const uploadItems = items.filter((item) => !SYNC_EXCLUDES.includes(item.name));

  const total = uploadItems.length;
  core.info(`==> SCP upload queue: ${total} top-level item(s)`);

  for (let i = 0; i < uploadItems.length; i++) {
    const localPath = path.join(work, uploadItems[i].name);
    const percent = total > 0 ? Math.round(((i + 1) / total) * 100) : 100;
    const scpArgs = [
      "-O",
      "-r",
      "-p",
      ...SSH_BASE_ARGS,
      localPath,
      `${sshHost}:${vmwork}/`
    ];

    core.info(`[${i + 1}/${total}] ${percent}% Uploading: ${localPath} -> ${sshHost}:${vmwork}/`);
    await exec.exec("scp", scpArgs, { silent: true });
  }

  core.info("==> Done.");
}

// Push the runner work dir into the VM with rsync or scp.
export async function pushToVM(method, sshHost, work, vmwork, debug) {
  if (method === 'scp') {
    core.info("Syncing via SCP");
    await scpToVM(sshHost, work, vmwork, debug);
  } else {
    core.info("Syncing via Rsync");
    const rsyncArgs = [debug === 'true' ? "-avrtopg" : "-artopg"];
    for (const ex of SYNC_EXCLUDES) {
      rsyncArgs.push("--exclude", ex);
    }
    rsyncArgs.push("-e", "ssh", work + "/", `${sshHost}:${vmwork}/`);
    await exec.exec("rsync", rsyncArgs);
  }
}

// Copy the VM work dir back to the runner with rsync or tar over ssh.
export async function pullFromVM(method, sshHost, work, vmwork, debug) {
  if (method === 'scp') {
    const remoteTarCmd = `cd "${vmwork}" && tar -cf - --exclude .git .`;
    core.info(`Remote tar: ${remoteTarCmd}`);
    await new Promise((resolve, reject) => {
      const sshProc = spawn("ssh", [...SSH_BASE_ARGS, sshHost, remoteTarCmd]);
      const tarProc = spawn("tar", ["-xf", "-"], { cwd: work });
      sshProc.stdout.pipe(tarProc.stdin);
      sshProc.stderr.on('data', (d) => core.info(`[SSH] ${d}`));
      tarProc.stderr.on('data', (d) => core.info(`[TAR] ${d}`));
      // Settle only once both sides have exited, and succeed only if both did:
      // tar can exit 0 on a complete archive even though the remote side failed.
      const codes = {};
      let settled = false;
      const fail = (err) => { if (!settled) { settled = true; reject(err); } };
      const done = (name, code) => {
        codes[name] = code;
        if (!('ssh' in codes) || !('tar' in codes) || settled) return;
        settled = true;
        if (codes.ssh !== 0) reject(new Error(`SSH exited ${codes.ssh}`));
        else if (codes.tar !== 0) reject(new Error(`tar exited ${codes.tar}`));
        else resolve();
      };
      sshProc.on('close', (code) => done('ssh', code));
      tarProc.on('close', (code) => done('tar', code));
      sshProc.on('error', fail);
      tarProc.on('error', fail);
    });
  } else {
    await exec.exec("rsync", [
      debug === 'true' ? "-av" : "-a",
      "--exclude", ".git",
      "-e", "ssh",
      `${sshHost}:${vmwork}/`,
      `${work}/`
    ]);
  }
}
