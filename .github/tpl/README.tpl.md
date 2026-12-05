# Run GitHub CI in {{VM_NAME}} ![Test](https://github.com/{{GITHUB_REPOSITORY}}/workflows/Test/badge.svg)

Use this action to run your CI in {{VM_NAME}}.

GitHub Actions only supports Ubuntu, Windows, and macOS runners. This action launches the latest {{VM_NAME}} in a QEMU VM on an Ubuntu runner, so you can build and test software targeting the Hurd.

The image is always the latest available from [cdimage.debian.org](https://cdimage.debian.org/cdimage/ports/latest/hurd-amd64/).


## 1. Example: `test.yml`

```yml
name: Test

on: [push]

jobs:
  test:
    runs-on: {{VM_RUNS_ON}}
    name: A job to run test in {{VM_NAME}}
    env:
      MYTOKEN : ${{ secrets.MYTOKEN }}
      MYTOKEN2: "value2"
    steps:
    - uses: actions/checkout@v6
    - name: Test in {{VM_NAME}}
      id: test
      uses: {{GITHUB_REPOSITORY}}@{{LATEST_MAJOR}}
      with:
        envs: 'MYTOKEN MYTOKEN2'
        prepare: |
          apt-get update
          apt-get install -y curl

        run: |
{{VM_RUN}}
```

The `envs: 'MYTOKEN MYTOKEN2'` is the env names that you want to pass into the VM.

The `run: xxxxx` is the command you want to run in the VM.

The env variables are all copied into the VM, and the source code and directory are all synchronized into the VM.

The working dir for `run` in the VM is the same as in the host machine.

All the source code tree in the host machine are mounted into the VM.

All the `GITHUB_*` as well as `CI=true` env variables are passed into the VM.


## 2. Share code

The action defaults to `sync: rsync`, but the default {{VM_NAME}} image does not include `rsync`.

If `rsync` is missing in the VM, the action falls back to `scp` automatically.

To use true `rsync` mode, install `rsync` in the VM first (for example in `prepare`). Otherwise, use `sync: scp` explicitly:

```yaml
    - name: Test
      uses: {{GITHUB_REPOSITORY}}@{{LATEST_MAJOR}}
      with:
        sync: scp
```

Set `sync: no` to skip file syncing entirely.

When using `rsync` or `scp`, files are copied back from the VM to the host after `run`, even when `prepare` or `run` fails (the step still fails), so build logs and test results can be uploaded by later steps such as `if: always()` artifact uploads.

You can set `copyback: false` to skip copying files back from the VM to the host:

```yaml
    - name: Test
      uses: {{GITHUB_REPOSITORY}}@{{LATEST_MAJOR}}
      with:
        sync: rsync
        copyback: false
```


## 3. NAT from host runner to the VM

You can add NAT port forwarding between the host and the VM:

```yaml
    - name: Test
      uses: {{GITHUB_REPOSITORY}}@{{LATEST_MAJOR}}
      with:
        nat: |
          "8080": "80"
          "8443": "443"
          udp:"8081": "80"
```


## 4. Set memory and CPU

The default memory is 2048MB. Use `mem` to change it:

```yaml
    - name: Test
      uses: {{GITHUB_REPOSITORY}}@{{LATEST_MAJOR}}
      with:
        mem: 4096
```

The VM uses 1 CPU core by default. Use `cpu` to increase it:

```yaml
    - name: Test
      uses: {{GITHUB_REPOSITORY}}@{{LATEST_MAJOR}}
      with:
        cpu: 3
```


## 5. Custom shell

You can use multiple steps with a custom shell:

Each custom shell step starts in `$GITHUB_WORKSPACE` inside the VM. With `sync: rsync` or `sync: scp`, the work tree is copied into the VM before the step and back to the runner after it (unless `copyback: false`), so files created in a custom shell step are visible to later host steps.

```yaml
    steps:
    - uses: actions/checkout@v6
    - name: Start VM
      uses: {{GITHUB_REPOSITORY}}@{{LATEST_MAJOR}}
      with:
        sync: rsync
    - name: Custom shell step 1
      shell: {{VM_OS_NAME}} {0}
      run: |
        pwd
        echo "this is step 1, running inside the VM"
    - name: Custom shell step 2
      shell: {{VM_OS_NAME}} {0}
      run: |
        pwd
        echo "this is step 2, running inside the VM"
```


## 6. Disable cache

By default, the action caches the VM disk image to speed up subsequent runs. To disable caching:

```yml
    - name: Test
      uses: {{GITHUB_REPOSITORY}}@{{LATEST_MAJOR}}
      with:
        disable-cache: true
```


## 7. Custom data directory

By default, VM images are stored in `$RUNNER_TEMP/hurd-vm-data`. Use `data-dir` to store them elsewhere:

```yml
    - name: Test
      uses: {{GITHUB_REPOSITORY}}@{{LATEST_MAJOR}}
      with:
        data-dir: /mnt/fast-storage/hurd-vm
```


## 8. Debug logging

Set `debug: true` to enable verbose logging throughout the action (SSH attempts, timing, file listings, etc.):

```yaml
    - name: Test
      uses: {{GITHUB_REPOSITORY}}@{{LATEST_MAJOR}}
      with:
        debug: true
```


## 9. Debug on error

Set `debug-on-error: true` to pause the action when `prepare` or `run` fails. After debugging inside the VM, run `touch ~/continue` to resume.

```yaml
    - name: Test
      uses: {{GITHUB_REPOSITORY}}@{{LATEST_MAJOR}}
      with:
        debug-on-error: ${{ vars.DEBUG_ON_ERROR }}
```

# Under the hood

We use QEMU to run the {{VM_NAME}} VM.

Debian GNU/Hurd is a port of the Debian GNU system to the GNU Hurd kernel (based on GNU Mach).
More information: https://www.debian.org/ports/hurd/

## 10. Upgrading from v1

v2 changes behaviour that workflows may depend on:

- **Copyback also happens when `prepare` or `run` fails.** The step still fails afterwards with the original error (except with `debug-on-error: true`: after the debugging pause ends, the action continues as if the script had succeeded, as in v1). Workarounds that make `run` always `exit 0` just to get files back are no longer needed; upload logs in a later step with `if: always()`.
- **Custom shell steps (`shell: hurd {0}`) start in `$GITHUB_WORKSPACE`** inside the VM, with `GITHUB_*` and `envs` paths rewritten to the VM, and with `sync: rsync` or `scp` they copy the work tree into the VM before the step and back after it (unless `copyback: false`). The upload copies the runner's tree over the VM's without deleting anything: files changed on both sides take the runner's version (including everything under `.git`, which copyback never brings back), while files that exist only in the VM remain for later steps. Steps are therefore not isolated from each other.
- **`scp` inside the VM does not copy files to the runner**: `scp file .` in `run` copies within the VM. Files reach the runner through copyback.
- **The `$HOME/work` symlink is not created when it would point to itself** (as for `root`, whose work directory is `/root/work`).
- A failed step now reports `'run' failed in the VM: ssh exited with code N` (or `'prepare' …`).
