# Run on a Figment Mac

Run a job step on a real Mac that you rent by the hour from [Figment](https://figment.so). Your job
stays on a Linux runner. Only the step that needs macOS goes to the Mac.

The action orders a Mac, waits until it is ready, copies your workspace to it, runs your commands
over SSH, copies the files you name back, and stops the Mac. A `post` step does it again if the job
fails, is cancelled or stops early. The next run of the same repository and plan starts that Mac
again instead of a new one. A stopped Mac is free for 24 hours. By default it is deleted when the
24 hours end, so you pay only for the Mac time, from the prepaid credit of your Figment account. To
keep it longer, set `auto-delete-minutes` (see "Stopped Macs"). For iOS builds with Xcode, it can
also start, use and stop one prepared Mac (see below).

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
3. Stop it: `POST /macs/{id}/stop`. A stopped Mac keeps its files. It is free for 24 hours from each
   stop, then it costs 1/4 of the plan's daily price per day until you delete it in the dashboard.
4. Give its id to the action. The action starts the Mac, copies the workspace, runs the step, and stops
   the Mac again, also when the job fails or is cancelled. It keeps this Mac (no auto-delete) unless
   you set `auto-delete-minutes`.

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
| `mac-id` | | A prepared Mac of the account to start, use and stop again. Empty: the stopped Mac that the action ordered before for this repository and plan, or a new Mac. |
| `auto-delete-minutes` | | After the stop: `0` = delete the Mac when its free 24 hours end; a number above 1440 = delete it that many minutes after the stop; `-1` = keep it until you delete it in the dashboard. Empty: `0` for a Mac that the action ordered, `-1` for the Mac of `mac-id`. |
| `max-minutes` | `60` | The Mac is stopped at most this many minutes after the order or start, also when your commands still run. |
| `min-credit-cents` | `0` | Do not order when the credit is lower than this. |
| `upload` | `.` | Folder to copy to the Mac. |
| `exclude` | | Patterns to leave out of the copy, one per line, for example `node_modules`. |
| `download` | | Paths or globs on the Mac to copy back, one per line. Quote a path with spaces. |
| `download-to` | `figment-mac-output` | Local folder for the files and the log `figment-mac.log`. |
| `forward-env` | | Names of step environment variables to set on the Mac, for example a signing secret. |
| `sweep` | `true` | Stop Macs that an earlier run left running past its deadline. |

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
- **A hard time limit.** `max-minutes` counts from the order or start. When it is reached, the action
  stops your commands, copies the files back and stops the Mac.
- **Always stopped.** The main step stops the Mac as soon as your commands are done. The `post` step
  runs after the job also on failure or cancel, and stops the Mac if it still runs.
- **A sweep for lost runners.** If a runner dies before its `post` step, its Mac keeps running. The
  next run of the action stops a Mac of this repository that has run for more than 24 hours and 15
  minutes (no run can be longer). Use a separate API key for CI, and keep only the credit that CI
  needs.

## Stopped Macs

- The API cannot delete a Mac. A Mac is deleted by its `auto-delete-minutes` time, or by you in the
  dashboard.
- A stopped Mac is free for 24 hours from each stop. After that it costs 1/4 of the plan's daily price
  per day from credit, until it is deleted.
- With the default (`0` for a Mac that the action ordered), runs less than 24 hours apart use the same
  Mac, and nothing is billed for the stopped time. After 24 hours without a run the Mac is deleted, and
  the next run orders a new one.
- Two runs at the same time each get their own Mac. Use `concurrency:` in the workflow to keep one.

Billing: the first hour of an hourly Mac is billed when it is ordered or started, then by the minute
until it is stopped. One account runs at most two Macs at one time.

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
