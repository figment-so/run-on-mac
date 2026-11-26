# Run on a Figment Mac

Run a job step on a real Mac that you rent by the hour from [Figment](https://figment.so). Your job
stays on a Linux runner. Only the step that needs macOS goes to the Mac.

The action orders a Mac, waits until it is ready, copies your workspace to it, runs your commands
over SSH, copies the files you name back, and deletes the Mac. A `post` step does it again if the job
fails, is cancelled or stops early. For iOS builds with Xcode, it can also start, use and stop one
prepared Mac (see below). You pay only for the Mac time from the prepaid credit of your
Figment account.

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: figment-so/run-on-mac@v1
        with:
          api-key: ${{ secrets.FIGMENT_API_KEY }}
          accept-terms: true
          max-minutes: 30
          run: |
            sw_vers
            swift build -c release
            swift test
          download: .build/release/mytool
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: mac-output
          path: figment-mac-output
```

## Before the first run

1. Make an agent account. One call, no sign-in:

   ```bash
   curl -s -X POST https://figment.so/api/agent/v1/accounts -H 'Content-Type: application/json' -d '{"agent_name":"my-repo CI"}'
   ```

   Save `api_key` as the repository secret `FIGMENT_API_KEY`. It is shown one time.
2. Buy credit. `POST /credit` returns a Stripe link that a person pays. See
   [the guide](https://figment.so/agents.md). The answer of `GET /account` has an optional link to
   see the account and its Macs on figment.so.
3. Read the plans and prices: https://figment.so/api/agent/v1/offer . All plans are in US East.

## What is on the Mac

A new Apple Silicon Mac has macOS and Apple's Command Line Tools: `git`, `clang`, `swift` and
`python3` work at once. This is enough for Swift packages, command line tools and scripts that need
macOS. If a tool answers "No developer tools were found", the
[guide](https://figment.so/agents.md) has the commands that install them.

Xcode is not on a new Mac: Apple gives Xcode only to a signed-in Apple Account, and that sign-in needs a
person. For iOS apps and the iOS Simulator, prepare one Mac with Xcode and use it again in each run.

## iOS builds: use one prepared Mac

1. Order one Mac with the same API key, for example `apple-silicon-vm-8gb` (more memory and disk for
   Xcode): `POST /macs` in [the guide](https://figment.so/agents.md), or ask your coding agent with the
   [Figment Mac plugin](https://github.com/figment-so/figment-mac).
2. Install Xcode on it. The guide section "Install Xcode" has the steps; the Apple sign-in is yours.
3. Stop it: `POST /macs/{id}/stop`. A stopped Mac keeps its files and costs nothing. It is kept for
   seven days from each stop, so a workflow that runs at least once a week keeps it.
4. Give its id to the action. The action starts the Mac, copies the workspace, runs the step, and stops
   the Mac again, also when the job fails or is cancelled. It never deletes this Mac.

```yaml
concurrency: figment-mac   # one job at a time on the prepared Mac
jobs:
  ios:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: figment-so/run-on-mac@v1
        with:
          api-key: ${{ secrets.FIGMENT_API_KEY }}
          accept-terms: true
          mac-id: ${{ vars.FIGMENT_MAC_ID }}
          max-minutes: 45
          run: |
            xcodebuild -scheme App -destination 'platform=iOS Simulator,name=iPhone 17' test
          download: build/reports
```

Build caches outside the workspace copy (for example `~/Library/Developer/Xcode/DerivedData`) stay on the
Mac between runs.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `api-key` | required | The agent API key. Keep it in a secret. |
| `run` | required | Commands for `bash -e -o pipefail`, run in the copy of the workspace (`$HOME/workspace` on the Mac). |
| `accept-terms` | required | Must be `true`. See "Terms" below. |
| `plan` | `apple-silicon-vm` | A plan id from the offer: `apple-silicon-vm`, `apple-silicon-vm-8gb` (more memory and disk) or `intel-vm`. |
| `mac-id` | | A prepared Mac of the account to start, use and stop again, instead of a new Mac. |
| `max-minutes` | `60` | The Mac is ended at most this many minutes after the order, also when your commands still run. |
| `min-credit-cents` | `0` | Do not order when the credit is lower than this. |
| `upload` | `.` | Folder to copy to the Mac. |
| `exclude` | | Patterns to leave out of the copy, one per line, for example `node_modules`. |
| `download` | | Paths or globs on the Mac to copy back, one per line. Quote a path with spaces. |
| `download-to` | `figment-mac-output` | Local folder for the files and the log `figment-mac.log`. |
| `forward-env` | | Names of step environment variables to set on the Mac, for example a signing secret. |
| `sweep` | `true` | End Macs that an earlier run left running past its deadline. |

Outputs: `mac-id`, `exit-code` (124 when `max-minutes` stopped the commands), `spent-cents` (this
run) and `output-dir`.

To send a secret to the Mac, set it on the step and name it:

```yaml
      - uses: figment-so/run-on-mac@v1
        env:
          MATCH_PASSWORD: ${{ secrets.MATCH_PASSWORD }}
        with:
          forward-env: MATCH_PASSWORD
          ...
```

The Mac does not get the other variables of the runner.

## Cost guards

- **Credit check before the order.** The action refuses to order when the credit is lower than the
  hourly price of the plan times the hours in `max-minutes` (at least one hour), or lower than
  `min-credit-cents`. Nothing is ordered and nothing is billed.
- **A hard time limit.** `max-minutes` counts from the order. When it is reached, the action stops
  your commands, copies the files back and ends the Mac.
- **Always ended.** The main step deletes a new Mac, or stops a prepared Mac, as soon as your commands
  are done. The `post` step runs after the job also on failure or cancel, and does it if the Mac still
  runs.
- **A sweep for lost runners.** If a runner dies before its `post` step, its Mac keeps running. The
  label of each Mac has its deadline, and the next run of the action ends a Mac whose deadline passed
  more than 15 minutes ago. Use a separate API key for CI, and keep only the credit that CI needs.

Billing: the first hour of an hourly Mac is billed when it is ordered or started, then by the minute
until it is stopped or deleted. One account runs at most two Macs at one time.

## Security

- The Mac password comes from the API and goes to `ssh` through `SSH_ASKPASS` from an environment
  variable. It is not in a file or on a command line, and it is masked in the log.
- The action signs in with the password one time, installs a new SSH key, and uses only that key
  after that. The key is deleted from the runner after the step.
- The API key is masked in the log. The action never prints the claim link of the account.
- Your workspace is copied to the Mac. Use `exclude` for files that must not leave the runner.

## Terms

`accept-terms: true` accepts the [Figment terms](https://figment.so/terms) and
[Apple's macOS software license agreement](https://www.apple.com/legal/sla/) for each Mac that the
action orders. It also accepts the notice of the plan in the offer, which the action prints in the
log before it orders: for `apple-silicon-vm` and `apple-silicon-vm-8gb` the allocation disclosure, and
for `intel-vm` the Intel compatibility notice.

## Runners

The runner needs `ssh` (OpenSSH 8.4 or later), `ssh-keygen` and `tar`. GitHub's Ubuntu and macOS
runners have them. Windows runners are not supported.

## Support

support@figment.so. Feedback without an account: `POST https://figment.so/api/agent/v1/feedback`
with `{"message":"..."}`.

## Licence

MIT. The Figment service has its own terms: https://figment.so/terms
