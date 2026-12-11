# Your first Work review

## Try a review before installing

Download and extract the Apex repository, then open
`dashboard/static/first-task.html` in your browser. If Apex is already running,
choose **Work → Practice a review**. The three practice tasks run locally,
including when your computer is offline.

1. Start with **Release notes**. Attempt 1 has one passing check for a nonempty
   file and one failing check for the missing text `## Known issues`.
2. Type that heading and an issue in the draft, or choose **Append example
   revision**. Choose **Check draft**. The second attempt shows which result
   changed.
3. Select **Attempt 1** to read or download the original checked draft. Your
   edits stay in the editor. You can also try a meeting recap or a decision
   memo. Closing or reloading the page clears the practice session.

![Release notes after a retry, with the file check unchanged and the required text check now passing](assets/first-task-review.png)

## Run a real task with OpenAI on Windows

1. Open **Apex.bat** inside the extracted project or Git checkout. Allow time
   for the first dependency install. If it installs Python and asks you to
   reopen the launcher, close that window and open **Apex.bat** again.
2. On a fresh setup, choose **3 · OpenAI**. Enter a key for your funded API
   project at the hidden prompt on your own PC. Apex selects `gpt-4o-mini`
   and saves a newly entered key in the local `.env`. An existing configured
   model can skip the chooser. To switch an existing install, set
   `AGENT_MODEL=gpt-4o-mini` in its `.env` and relaunch. [OpenAI project keys](https://platform.openai.com/api-keys)
3. Open the dashboard URL printed in the launch window. In Apex chat, ask
   “Create a release-notes goal with two completion checks. The file
   release-notes.md must exist and must contain the text ## Known issues.”
4. In **Work**, add a task to write release notes about a calendar time zone
   fix. Open it, select **API credits**, select your goal under **Goal checks**,
   inspect the criteria and choose **Give to Apex**. This uses your provider
   account. Work's default task-runner budget is $0.50 per run. A retry starts
   another run.
5. Open the task in **Review**. Read the deliverable and expand the attempt
   to inspect evidence. If it needs revision, update the task instructions and
   choose **Ask Apex again**. Compare the attempts before choosing **Mark
   done**. A live model may satisfy both checks on its first try. The offline
   practice above always gives you a missing heading to fix.

| If you see this | What to do |
|---|---|
| The launcher file opens as text on GitHub | Extract the repository ZIP first and open the copy of Apex.bat on your PC. |
| An API authentication or quota error | Check the key's project and available API balance in your provider account. |
| No goals under Goal checks | Create the goal with file and text checks in Apex chat, then reopen the task. |
| A check passed but the writing needs work | Read the artifact and ask for a revision. The text check only verifies the specified text. |

For file locations and retry behavior, see [Work](WORK.md). For installation
diagnostics, see [Testing](TESTING.md). If you get stuck, report your operating
system, the step and the error with private details removed.
[Report a first-run problem](https://github.com/Alexkhouryyy/Apex/issues/new?template=first-run.yml)
