import * as core from '@actions/core';
import * as fs from 'fs';

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Ask QEMU to exit, wait for it, and kill it if it does not exit in time.
// Waiting matters: a VM left running is only reaped by the runner's orphan
// process cleanup at the end of the job.
async function stopQemu(pid, timeoutMs = 15000) {
  core.info(`Shutting down QEMU (PID ${pid})...`);
  try {
    process.kill(pid, 'SIGTERM');
  } catch (e) {
    core.info(`QEMU process already exited: ${e.message}`);
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) {
      core.info("QEMU exited.");
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  core.warning(`QEMU did not exit within ${timeoutMs / 1000}s of SIGTERM; sending SIGKILL.`);
  try {
    process.kill(pid, 'SIGKILL');
  } catch (e) { /* already gone */ }
}

async function cleanup() {
  try {
    const pidFile = core.getState('pidFile');
    let pidText = core.getState('qemuPid');
    if (!pidText && pidFile && fs.existsSync(pidFile)) {
      pidText = fs.readFileSync(pidFile, 'utf8').trim();
    }
    const pid = parseInt(pidText, 10);
    if (pid > 0) {
      await stopQemu(pid);
    } else {
      core.info(`No QEMU process to stop (saved pid: '${pidText || ''}', pid file: '${pidFile || ''}', exists: ${!!pidFile && fs.existsSync(pidFile)}).`);
    }
    if (pidFile && fs.existsSync(pidFile)) {
      fs.unlinkSync(pidFile);
    }

    // Remove SSH key
    const sshKeyPath = core.getState('sshKeyPath');
    if (sshKeyPath) {
      for (const f of [sshKeyPath, `${sshKeyPath}.pub`]) {
        if (fs.existsSync(f)) {
          fs.unlinkSync(f);
        }
      }
    }

    core.info("Cleanup complete.");
  } catch (error) {
    core.warning(`Cleanup failed: ${error.message}`);
  }
}

cleanup();
