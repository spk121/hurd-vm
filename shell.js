// Entry point for the custom shell wrapper (`shell: hurd {0}`).
//
// The wrapper written by index.js runs:
//   <node> shell.js <config.json> <script-file>
//
// With sync rsync/scp the work tree is copied into the VM once when the main
// action step starts and copied back once when it ends, so files created by a
// later custom-shell step would never reach the runner (same issue as
// vmactions/freebsd-vm#128). So each custom-shell step syncs itself: push the
// work tree, run the script in $GITHUB_WORKSPACE (rewritten to the VM path),
// then pull the tree back unless copyback is false. A failed pull fails a
// successful step, but never hides the script's own exit code.

import * as fs from 'fs';
import { buildSSHScript, runSSHOnce, pushToVM, pullFromVM } from './lib.js';

async function main() {
  const [configPath, scriptPath] = process.argv.slice(2);
  if (!configPath || !scriptPath) {
    console.error("usage: shell.js <config.json> <script-file>");
    return 2;
  }
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const sshConfig = {
    host: cfg.host,
    work: cfg.work,
    vmwork: cfg.vmwork,
    userEnvNames: cfg.userEnvNames || [],
  };
  const syncing = cfg.sync === 'rsync' || cfg.sync === 'scp';

  if (syncing) {
    try {
      await pushToVM(cfg.sync, cfg.host, cfg.work, cfg.vmwork, cfg.debug);
    } catch (err) {
      console.error(`Failed to sync the work tree to the VM: ${err.message}`);
      return 1;
    }
  }

  // The env/command-file prelude runs under `set -eu`; turn that off again so
  // the user's script gets plain `sh` semantics, as GitHub gives custom shells.
  const userScript = fs.readFileSync(scriptPath, 'utf8');
  const cmd = 'if [ -d "${GITHUB_WORKSPACE:-}" ]; then cd "$GITHUB_WORKSPACE"; fi\n'
    + 'set +eu\n'
    + userScript;

  let rc;
  try {
    rc = await runSSHOnce(cfg.host, Buffer.from(buildSSHScript(cmd, sshConfig)));
  } catch (err) {
    console.error(`ssh failed: ${err.message}`);
    rc = 1;
  }

  if (syncing && cfg.copyback !== 'false') {
    try {
      await pullFromVM(cfg.sync, cfg.host, cfg.work, cfg.vmwork, cfg.debug);
    } catch (err) {
      console.error(`Failed to copy the work tree back from the VM: ${err.message}`);
      if (rc === 0) rc = 1;
    }
  }
  return rc;
}

main().then(
  (rc) => process.exit(rc),
  (err) => { console.error(err && err.stack || err); process.exit(1); }
);
