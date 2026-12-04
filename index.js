import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as cache from '@actions/cache';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as https from 'https';
import { fileURLToPath } from 'url';
import { execSSH, shellQuote, pushToVM, pullFromVM, QUICK, QUICK_RM } from './lib.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Helper to expand shell-style variables
function expandVars(str, env) {
  if (!str) {
    return str;
  }
  return str.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (match, key) => {
    return env[key] || match;
  }).replace(/\$([a-zA-Z0-9_]+)/g, (match, key) => {
    return env[key] || match;
  });
}

// Parse shell-style config file
function parseConfig(filePath, initialEnv = {}) {
  if (!fs.existsSync(filePath)) {
    return initialEnv;
  }
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  const env = { ...initialEnv };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const match = trimmed.match(/^([a-zA-Z0-9_]+)=(.*)$/);
    if (match) {
      const key = match[1];
      let value = match[2];
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      value = expandVars(value, env);
      env[key] = value;
    }
  }
  return env;
}

function downloadFileOnce(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      file.destroy();
      fs.unlink(dest, () => { });
      reject(err);
    };

    const handleResponse = (response) => {
      if (response.statusCode === 301 || response.statusCode === 302 || response.statusCode === 307 || response.statusCode === 308) {
        if (response.headers.location) {
          core.info(`Redirecting to ${response.headers.location}`);
          https.get(response.headers.location, handleResponse).on('error', fail);
          return;
        }
      }

      if (response.statusCode !== 200) {
        fail(new Error(`Failed to download ${url}: Status Code ${response.statusCode}`));
        return;
      }

      // A socket reset mid-body errors on the response stream, not the
      // request; without this the file never 'finish'es and the job hangs.
      response.on('error', fail);
      response.pipe(file);
    };

    https.get(url, handleResponse).on('error', fail);

    file.on('finish', () => {
      if (settled) return;
      settled = true;
      file.close(() => resolve());
    });

    file.on('error', fail);
  });
}

// Transient network errors (e.g. ECONNRESET) should not fail the whole job:
// retry a few times with a growing backoff before giving up.
// (Ported from vmactions/freebsd-vm.)
async function downloadFile(url, dest, retries = 4) {
  core.info(`Downloading ${url} to ${dest}`);
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await downloadFileOnce(url, dest);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const delayMs = 3000 * (attempt + 1);
        core.warning(`Download failed: ${err.message}, retrying in ${delayMs / 1000}s (${attempt + 1}/${retries})...`);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastErr;
}

async function handleErrorWithDebug(sshHost, debug) {
  core.warning("Debug-on-error is enabled. The VM is paused; run 'touch ~/continue' in the VM to continue.");

  const args = [
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=/dev/null",
    "-o", "ConnectTimeout=3",
    sshHost
  ];

  core.info("Monitoring ~/continue file in the VM...");
  const continueFile = "~/continue";
  let finished = false;
  let counter = 0;
  while (!finished) {
    counter++;
    try {
      if (debug === 'true') {
        core.info(`[Debug] Checking for ${continueFile} in VM (Attempt ${counter})...`);
      }
      const exitCode = await exec.exec("ssh", [...args, `test -f ${continueFile}`], {
        silent: true,
        ignoreReturnCode: true,
      });

      if (exitCode === 0) {
        core.info(`${continueFile} found. Cleaning up and continuing...`);
        await exec.exec("ssh", [...args, `rm -f ${continueFile}`], { silent: true });
        finished = true;
      } else if (exitCode === 1) {
        await new Promise(r => setTimeout(r, 5000));
      } else {
        throw new Error("The VM has exited (SSH connection failed), so the debugging process is terminating.");
      }
    } catch (e) {
      throw new Error("The VM has exited, so the debugging process is terminating.");
    }
  }
}

async function install(sync, debug) {
  const start = Date.now();
  core.info("Installing dependencies...");
  if (process.platform === 'linux') {
    const pkgs = [
      "qemu-utils",
      "qemu-system-x86",
    ];

    if (sync === 'nfs') {
      pkgs.push("nfs-kernel-server");
    }

    const aptOpts = [
      "-o", "Acquire::Retries=3",
      "-o", "Dpkg::Options::=--force-confdef",
      "-o", "Dpkg::Options::=--force-confold",
      "-o", "Dpkg::Options::=--force-unsafe-io",
      "-o", "Acquire::Languages=none",
    ];

    await exec.exec("sudo", ["apt-get", "update", "-q"], { silent: true });
    await exec.exec("sudo", ["apt-get", "install", "-y", "-q", ...aptOpts, "--no-install-recommends", ...pkgs]);

    if (fs.existsSync('/dev/kvm')) {
      await exec.exec("sudo", ["chmod", "666", "/dev/kvm"]);
    }
  } else if (process.platform === 'darwin') {
    await exec.exec("brew", ["install", "qemu"]);
  } else if (process.platform === 'win32') {
    await exec.exec("choco", ["install", "qemu", "-y"]);
  }

  if (debug === 'true') {
    const elapsed = Date.now() - start;
    core.info(`install() took ${elapsed}ms`);
  }
}


// Generate an SSH key pair for VM access
async function generateSSHKey(keyPath) {
  if (!fs.existsSync(keyPath)) {
    await exec.exec("ssh-keygen", ["-t", "ed25519", "-f", keyPath, "-N", "", "-C", "hurd-vm-action"]);
  }
  return fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();
}

// Inject SSH public key into the Hurd disk image using qemu-nbd
async function prepareHurdImage(imagePath, sshKeyPub, debug) {
  core.info("Preparing Hurd image: injecting SSH key via qemu-nbd...");

  // Load the nbd kernel module with partition scanning support
  await exec.exec("sudo", ["modprobe", "nbd", "max_part=8"]);
  await new Promise(r => setTimeout(r, 1000));

  // Connect the image to the first available NBD device
  await exec.exec("sudo", ["qemu-nbd", "--format=raw", "--connect=/dev/nbd0", imagePath]);

  // Give the kernel time to read the partition table
  await new Promise(r => setTimeout(r, 2000));

  if (debug === 'true') {
    await exec.exec("sudo", ["fdisk", "-l", "/dev/nbd0"], { ignoreReturnCode: true });
  }

  await exec.exec("sudo", ["mkdir", "-p", "/mnt/hurd-root"]);

  // Hurd images commonly use p1 for swap and p2 for rootfs.
  // Try likely root partitions first, then fall back to the raw device.
  let mounted = false;
  for (const dev of ["/dev/nbd0p2", "/dev/nbd0p1", "/dev/nbd0"]) {
    const rc = await exec.exec("sudo", ["mount", dev, "/mnt/hurd-root"], { ignoreReturnCode: true });
    if (rc === 0) {
      core.info(`Mounted ${dev} successfully.`);
      mounted = true;
      break;
    }
    if (debug === 'true') {
      core.info(`mount ${dev} returned ${rc}, trying next...`);
    }
  }

  if (!mounted) {
    await exec.exec("sudo", ["qemu-nbd", "--disconnect", "/dev/nbd0"], { ignoreReturnCode: true });
    throw new Error("Could not mount any partition from Hurd image. Check that qemu-utils is installed and the image is valid.");
  }

  // Inject the SSH public key for root
  await exec.exec("sudo", ["mkdir", "-p", "/mnt/hurd-root/root/.ssh"]);

  const tmpKeyFile = path.join(os.tmpdir(), `hurd_authorized_keys_${Date.now()}`);
  fs.writeFileSync(tmpKeyFile, sshKeyPub + "\n", { mode: 0o600 });
  await exec.exec("sudo", ["cp", tmpKeyFile, "/mnt/hurd-root/root/.ssh/authorized_keys"]);
  fs.unlinkSync(tmpKeyFile);

  await exec.exec("sudo", ["chmod", "700", "/mnt/hurd-root/root/.ssh"]);
  await exec.exec("sudo", ["chmod", "600", "/mnt/hurd-root/root/.ssh/authorized_keys"]);
  await exec.exec("sudo", ["chown", "-R", "0:0", "/mnt/hurd-root/root/.ssh"]);

  // Ensure sshd allows root login with pubkey authentication.
  const sshdConfig = "/mnt/hurd-root/etc/ssh/sshd_config";
  if (fs.existsSync(sshdConfig)) {
    await exec.exec("sudo", ["sh", "-c",
      `printf '\\n# Added by hurd-vm action\\nPermitRootLogin yes\\nPubkeyAuthentication yes\\nAuthorizedKeysFile .ssh/authorized_keys\\n' >> ${sshdConfig}`
    ]);
    if (debug === 'true') {
      await exec.exec("sudo", ["tail", "-10", sshdConfig]);
    }
  } else {
    core.warning(`sshd_config not found at ${sshdConfig} — SSH key auth may not work.`);
  }

  // Unmount and disconnect cleanly
  await exec.exec("sudo", ["umount", "/mnt/hurd-root"]);
  await exec.exec("sudo", ["qemu-nbd", "--disconnect", "/dev/nbd0"]);
  await new Promise(r => setTimeout(r, 1000));

  core.info("Hurd image prepared successfully.");
}

// Parse the nat input lines into a list of { hostPort, guestPort, proto }
function parseNatPorts(nat) {
  if (!nat) return [];
  const result = [];
  for (const line of nat.split('\n')) {
    const trimmed = line.trim().replace(/['"]/g, '').replace(/\s+/g, '');
    if (!trimmed) continue;
    const isUdp = trimmed.startsWith('udp:');
    const clean = trimmed.replace(/^udp:/, '');
    const parts = clean.split(':');
    if (parts.length >= 2) {
      result.push({ hostPort: parts[0], guestPort: parts[1], proto: isUdp ? 'udp' : 'tcp' });
    }
  }
  return result;
}

// Launch QEMU in the background (daemonized)
async function startQemu(qemuSystem, imagePath, mem, cpu, sshPort, natPortsList, debug) {
  core.info(`Starting QEMU: ${qemuSystem} with image ${imagePath}`);

  const hostfwds = [
    `hostfwd=tcp:127.0.0.1:${sshPort}-:22`,
    ...natPortsList.map(({ hostPort, guestPort, proto }) =>
      `hostfwd=${proto}::${hostPort}-:${guestPort}`
    )
  ].join(',');

  const pidFile = path.join(os.tmpdir(), 'hurd-vm.pid');

  const args = [
    "-m", `${mem}`,
    "-drive", `file=${imagePath},format=raw,cache=writeback`,
    "-net", `user,${hostfwds}`,
    "-net", "nic,model=e1000",
    "-display", "none",
    "-daemonize",
    "-pidfile", pidFile,
  ];

  if (fs.existsSync('/dev/kvm')) {
    args.unshift("-enable-kvm");
  }

  if (cpu) {
    args.push("-smp", cpu);
  }

  await exec.exec(qemuSystem, args);
  core.info(`QEMU started. PID file: ${pidFile}`);
}

// Wait until SSH is accepting connections
async function waitForSSH(sshHost, timeoutSec, debug) {
  core.info(`Waiting for SSH on ${sshHost} (timeout: ${timeoutSec}s)...`);
  const start = Date.now();
  let attempt = 0;
  while ((Date.now() - start) / 1000 < timeoutSec) {
    attempt++;
    if (debug === 'true') {
      core.info(`SSH attempt ${attempt}...`);
    }
    const rc = await exec.exec("ssh", [
      "-o", "StrictHostKeyChecking=no",
      "-o", "UserKnownHostsFile=/dev/null",
      "-o", "ConnectTimeout=5",
      "-o", "BatchMode=yes",
      sshHost,
      "echo ssh-ready"
    ], { silent: debug !== 'true', ignoreReturnCode: true });

    if (rc === 0) {
      core.info(`SSH is ready after ${attempt} attempt(s) (${Math.round((Date.now() - start) / 1000)}s).`);
      return;
    }
    await new Promise(r => setTimeout(r, 10000));
  }
  throw new Error(`Timed out waiting for SSH on ${sshHost} after ${timeoutSec}s`);
}

// Check whether rsync is available inside the VM.
async function hasRsyncInVM(sshHost) {
  const rc = await exec.exec("ssh", [
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=/dev/null",
    sshHost,
    "command -v rsync >/dev/null 2>&1"
  ], { silent: true, ignoreReturnCode: true });
  return rc === 0;
}

// State for the post step (cleanup.js). It is saved as soon as each value is
// known, and saved again after copyback: copyback copies the VM's _temp back
// over the runner's, which replaces the runner's GITHUB_STATE file (created
// empty in the VM) and would otherwise erase everything saved before it.
const cleanupState = {};
function saveCleanupState(name, value) {
  if (name) {
    cleanupState[name] = value;
  }
  for (const [k, v] of Object.entries(cleanupState)) {
    core.saveState(k, v);
  }
}

async function main() {
  try {
    // 1. Inputs
    const debug = core.getInput("debug");
    const mem = core.getInput("mem") || '2048';
    const cpu = core.getInput("cpu");
    const nat = core.getInput("nat");
    const envs = core.getInput("envs");
    const prepare = core.getInput("prepare");
    const run = core.getInput("run");
    const sync = core.getInput("sync").toLowerCase() || 'rsync';
    const copyback = core.getInput("copyback").toLowerCase();
    const disableCache = core.getInput("disable-cache").toLowerCase() === 'true';
    const debugOnError = core.getInput("debug-on-error").toLowerCase() === 'true';

    const work = path.join(process.env["HOME"], "work");
    const vmwork = '/root/work';
    // Parse user-specified env var names for path rewriting.
    const userEnvNames = envs ? envs.split(/\s+/).filter(Boolean) : [];

    // 2. Load Config
    const confPath = path.join(__dirname, 'conf/default.conf');
    if (!fs.existsSync(confPath)) {
      throw new Error(`Config not found: ${confPath}`);
    }
    const env = parseConfig(confPath);

    const imageUrl   = env['IMAGE_URL'];
    const qemuSystem = env['QEMU_SYSTEM'] || 'qemu-system-x86_64';
    const sshUser    = env['SSH_USER']    || 'root';
    const sshPort    = env['SSH_PORT']    || '2222';

    if (!imageUrl) {
      throw new Error(`IMAGE_URL not defined in ${confPath}`);
    }

    core.startGroup("Configuration");
    try {
      core.info(`QEMU System: ${qemuSystem}`);
      core.info(`Image URL:   ${imageUrl}`);
      core.info(`SSH User:    ${sshUser}`);
      core.info(`SSH Port:    ${sshPort}`);
    } finally {
      core.endGroup();
    }

    // 3. Generate SSH key pair
    core.startGroup("SSH Key");
    const sshDir = path.join(process.env["HOME"], ".ssh");
    let sshKeyPath, sshKeyPub;
    try {
      if (!fs.existsSync(sshDir)) {
        fs.mkdirSync(sshDir, { recursive: true });
      }
      sshKeyPath = path.join(sshDir, "hurd_vm_key");
      sshKeyPub = await generateSSHKey(sshKeyPath);
      saveCleanupState('sshKeyPath', sshKeyPath);
      core.info(`SSH public key: ${sshKeyPub}`);
    } finally {
      core.endGroup();
    }

    // 4. Install dependencies
    core.startGroup("Installing dependencies");
    try {
      await install(sync, debug);
    } finally {
      core.endGroup();
    }

    // 5. Cache restore
    // Use a weekly cache key to balance freshness and cache hit rate.
    const now = new Date();
    const weekKey = `${now.getFullYear()}-W${String(Math.ceil(((now - new Date(now.getFullYear(),0,1)) / 86400000 + 1) / 7)).padStart(2,'0')}`;
    const cacheKey = `hurd-image-latest-amd64-${weekKey}`;

    const dataDir = core.getInput("data-dir")
      ? expandVars(core.getInput("data-dir"), process.env)
      : path.join(process.env['RUNNER_TEMP'] || os.tmpdir(), 'hurd-vm-data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }

    const archiveFileName = 'debian-hurd.img.tar.gz';
    const archivePath = path.join(dataDir, archiveFileName);

    let cacheHit = false;
    core.startGroup("Cache");
    try {
      if (!disableCache) {
        try {
          const restoredKey = await cache.restoreCache(
            [archivePath],
            cacheKey,
            ['hurd-image-latest-amd64-']
          );
          if (restoredKey && fs.existsSync(archivePath)) {
            cacheHit = true;
            core.info(`Cache hit: ${restoredKey}`);
          } else {
            core.info("No cache hit for disk image.");
          }
        } catch (e) {
          core.warning(`Cache restore failed: ${e.message}`);
        }
      } else {
        core.info("Cache disabled.");
      }
    } finally {
      core.endGroup();
    }

    // 6. Download if not cached
    if (!cacheHit || !fs.existsSync(archivePath)) {
      core.startGroup("Downloading Hurd disk image");
      try {
        await downloadFile(imageUrl, archivePath);
      } finally {
        core.endGroup();
      }

      if (!disableCache) {
        core.startGroup("Saving image to cache");
        try {
          await cache.saveCache([archivePath], cacheKey);
          core.info(`Cache saved: ${cacheKey}`);
        } catch (e) {
          if (e.message && (e.message.includes('already exists') || e.message.includes('Cache already exists'))) {
            core.info(`Cache save skipped (benign): ${e.message}`);
          } else {
            core.warning(`Cache save failed: ${e.message}`);
          }
        } finally {
          core.endGroup();
        }
      }
    }

    // 7. Extract image
    core.startGroup("Extracting disk image");
    let imagePath;
    try {
      const extractDir = path.join(dataDir, 'hurd-extract');
      if (!fs.existsSync(extractDir)) {
        fs.mkdirSync(extractDir, { recursive: true });
      }
      const existingImgs = fs.readdirSync(extractDir).filter(f => f.endsWith('.img'));
      for (const f of existingImgs) {
        fs.unlinkSync(path.join(extractDir, f));
      }
      await exec.exec("tar", ["-xf", archivePath, "-C", extractDir]);
      const imgFiles = fs.readdirSync(extractDir).filter(f => f.endsWith('.img'));
      if (imgFiles.length === 0) {
        throw new Error(`No .img file found after extracting ${archivePath} into ${extractDir}`);
      }
      imagePath = path.join(extractDir, imgFiles[0]);
      core.info(`Using image: ${imagePath}`);
    } finally {
      core.endGroup();
    }

    // 8. Inject SSH key
    core.startGroup("Preparing image (SSH key injection)");
    try {
      await prepareHurdImage(imagePath, sshKeyPub, debug);
    } finally {
      core.endGroup();
    }

    // 9. NAT + start QEMU
    const natPortsList = parseNatPorts(nat);
    if (debug === 'true') {
      core.info(`NAT ports: ${JSON.stringify(natPortsList)}`);
    }

    core.startGroup("Starting Hurd VM");
    try {
      // Save before starting, so the post step can stop QEMU even if a later step fails.
      saveCleanupState('pidFile', path.join(os.tmpdir(), 'hurd-vm.pid'));
      await startQemu(qemuSystem, imagePath, mem, cpu, sshPort, natPortsList, debug);
      // Also record QEMU's pid itself, so cleanup does not depend on the pid
      // file still being there when the post step runs.
      const pidFile = path.join(os.tmpdir(), 'hurd-vm.pid');
      try {
        const qemuPid = fs.readFileSync(pidFile, 'utf8').trim();
        saveCleanupState('qemuPid', qemuPid);
        core.info(`QEMU pid: ${qemuPid}`);
      } catch (e) {
        core.warning(`Could not read QEMU pid file ${pidFile}: ${e.message}`);
      }
    } finally {
      core.endGroup();
    }

    // 10. Wait for SSH
    core.startGroup("Waiting for SSH");
    const sshHostAlias = 'hurd';
    try {
      const sshConfigPath = path.join(sshDir, "config");
      let sshConfigEntry = `Host ${sshHostAlias}\n`;
      sshConfigEntry += `  HostName 127.0.0.1\n`;
      sshConfigEntry += `  Port ${sshPort}\n`;
      sshConfigEntry += `  User ${sshUser}\n`;
      sshConfigEntry += `  IdentityFile ${sshKeyPath}\n`;
      sshConfigEntry += `  StrictHostKeyChecking no\n`;
      sshConfigEntry += `  UserKnownHostsFile /dev/null\n`;

      let sendEnvs = [];
      if (envs) sendEnvs.push(envs);
      sendEnvs.push("CI");
      if (sendEnvs.length > 0) {
        sshConfigEntry += `  SendEnv ${sendEnvs.join(" ")}\n`;
      }
      sshConfigEntry += "\n";
      sshConfigEntry += "Host *\n  StrictHostKeyChecking no\n";

      fs.writeFileSync(sshConfigPath, sshConfigEntry);

      if (debug === 'true') {
        core.info("SSH config:");
        core.info(fs.readFileSync(sshConfigPath, 'utf8'));
      }

      // Hurd can be slow to boot and start sshd, so use a long timeout here.
      await waitForSSH(sshHostAlias, 300, debug);
    } finally {
      core.endGroup();
    }

    const sshConfig = {
      host: sshHostAlias,
      work: work,
      vmwork: vmwork,
      userEnvNames: userEnvNames
    };

    // 12. onStarted hook
    const onStartedHook = path.join(__dirname, 'hooks', 'onStarted.sh');
    if (fs.existsSync(onStartedHook)) {
      core.startGroup("Running onStarted hook");
      try {
        const hookContent = fs.readFileSync(onStartedHook, 'utf8');
        await execSSH(hookContent, sshConfig, false, debug !== 'true');
      } finally {
        core.endGroup();
      }
    }

    // 13. File sync
    if (process.platform !== 'win32') {
      const homeDir = process.env.HOME;
      if (homeDir) {
        try {
          fs.chmodSync(homeDir, '755');
        } catch (err) {
          core.warning(`Failed to chmod ${homeDir}: ${err.message}`);
        }
      }
    }

    // These don't seem to be in the default Debian Hurd images and are complex to set up, so disallow them to avoid user confusion.
    if (sync === 'sshfs' || sync === 'nfs') {
      throw new Error(`Sync mode '${sync}' is not supported on Debian GNU/Hurd. Use 'rsync', 'scp', or 'no' instead.`);
    }

    // Also rsync isn't in the default Debian Hurd image,
    // but I don't want to get rid of this functionality yet.
    let effectiveSync = sync;
    if (effectiveSync === 'rsync' && !(await hasRsyncInVM(sshHostAlias))) {
      core.warning("rsync is not installed in the VM; falling back to scp for file sync.");
      effectiveSync = 'scp';
    }

    const isScpOrRsync = effectiveSync === 'scp' || effectiveSync === 'rsync';

    if (isScpOrRsync) {
      core.startGroup("Syncing source code to VM");
      try {
        // Short, idempotent housekeeping commands get a timeout and retries
        // so a wedged ssh session cannot hang the job for the 6h maximum.
        await execSSH(`rm -rf ${vmwork}`, { ...sshConfig }, false, false, QUICK_RM);
        await execSSH(`mkdir -p ${vmwork}`, { ...sshConfig }, false, false, QUICK);
        await pushToVM(effectiveSync, sshHostAlias, work, vmwork, debug);
        if (debug === 'true') {
          core.startGroup("Debug: VM work directory");
          try {
            await execSSH(`ls -la ${vmwork}`, { ...sshConfig }, false, false, QUICK);
          } finally {
            core.endGroup();
          }
        }
      } finally {
        core.endGroup();
      }
    }

    if (effectiveSync !== 'no') {
      core.startGroup("Creating workdir symlink");
      try {
        // Link $HOME/work to the VM work dir, unless they are the same path
        // (as for root, where vmwork is /root/work): there `ln` would create a
        // self-referencing work/work link inside the workspace. Also safe to
        // retry: an existing $HOME/work is left alone.
        const linkCmd = [
          `vmwork=${shellQuote(vmwork)}`,
          'home=$(cd "$HOME" && pwd -P)',
          'if [ "$home/work" != "$vmwork" ] && [ ! -e "$HOME/work" ] && [ ! -L "$HOME/work" ]; then',
          '  ln -s "$vmwork" "$HOME/work"',
          'fi',
        ].join('\n');
        await execSSH(linkCmd, { ...sshConfig }, false, false, QUICK);
      } finally {
        core.endGroup();
      }
    }

    // Register custom shell wrapper (`shell: hurd {0}`). Each such step runs
    // shell.js, which syncs the work tree to the VM, runs the script in
    // $GITHUB_WORKSPACE with the same env rewriting as prepare/run, and copies
    // the tree back (unless copyback is false).
    {
      const localBinDir = path.join(process.env["HOME"], ".local", "bin");
      if (!fs.existsSync(localBinDir)) {
        fs.mkdirSync(localBinDir, { recursive: true });
      }
      const shellConfigPath = path.join(localBinDir, `.${sshHostAlias}-shell.json`);
      fs.writeFileSync(shellConfigPath, JSON.stringify({
        host: sshHostAlias,
        work,
        vmwork,
        userEnvNames,
        sync: effectiveSync,
        copyback,
        debug,
      }, null, 2));
      const sshWrapperPath = path.join(localBinDir, sshHostAlias);
      fs.writeFileSync(sshWrapperPath,
        `#!/usr/bin/env sh\n\nexec ${shellQuote(process.execPath)} ${shellQuote(path.join(__dirname, 'shell.js'))} ${shellQuote(shellConfigPath)} "$1"\n`);
      fs.chmodSync(sshWrapperPath, '755');
    }

    // 14. onInitialized hook
    const onInitializedHook = path.join(__dirname, 'hooks', 'onInitialized.sh');
    if (fs.existsSync(onInitializedHook)) {
      core.startGroup("Running onInitialized hook");
      try {
        const hookContent = fs.readFileSync(onInitializedHook, 'utf8');
        await execSSH(hookContent, sshConfig, false, debug !== 'true');
      } finally {
        core.endGroup();
      }
    }

    // 15./16. prepare and run. A failure is remembered rather than thrown
    // right away, so that copyback still happens: build logs and other
    // results are most needed when something failed. The step then fails.
    let stepError = null;
    const runStep = async (name, script) => {
      if (stepError || !script) return;
      core.startGroup(`Run '${name}' in VM`);
      try {
        const cmd = (effectiveSync !== 'no') ? `cd "$GITHUB_WORKSPACE"\n${script}` : script;
        await execSSH(cmd, { ...sshConfig });
      } catch (err) {
        if (debugOnError) {
          await handleErrorWithDebug(sshHostAlias, debug);
        } else {
          stepError = new Error(`'${name}' failed in the VM: ${err.message}`);
        }
      } finally {
        core.endGroup();
      }
    };
    await runStep('prepare', prepare);
    await runStep('run', run);

    // 17. Copyback results from VM to host, whether or not prepare/run succeeded.
    if (copyback !== 'false' && effectiveSync !== 'no') {
      const workspace = process.env['GITHUB_WORKSPACE'];
      if (workspace) {
        core.startGroup("Copyback artifacts");
        try {
          await pullFromVM(effectiveSync, sshHostAlias, work, vmwork, debug);
        } catch (err) {
          if (!stepError) throw err;
          // Do not let a copyback problem hide the real failure.
          core.warning(`Copyback failed: ${err.message}`);
        } finally {
          saveCleanupState();
          core.endGroup();
        }
      }
    }

    if (stepError) {
      throw stepError;
    }

  } catch (error) {
    core.setFailed(error.message);
    process.exit(1);
  }
}

main();
