# subgigs-noti

# Railway Variables

Set these four variables in your Railway service under **Variables**. All four are needed.

| Variable | What to put | What it means |
| --- | --- | --- |
| `SG_USERNAME` | Your SubsGigs username (a leading `@` is ignored) | The account the bot signs in to and watches campaigns as. Spot availability and whether you have already entered a campaign are checked against this account. |
| `SG_PASSWORD` | Your SubsGigs password | Used to sign in again automatically whenever your session expires. If it is wrong or missing, the bot cannot run. |
| `TELEGRAM_BOT_TOKEN` | The token for your own Telegram bot (from @BotFather) | Identifies the bot that sends you alerts. Without it, no alerts are delivered. |
| `TELEGRAM_CHAT_ID` | The chat ID of the Telegram chat that should receive alerts | Decides where alerts go. The bot also only answers commands (such as `/status`) from this chat. |

**Optional:** set `NTFY_TOPIC` to get the same alerts in the [ntfy](https://ntfy.sh) app. Use the topic you subscribed to there, and pick a long, hard-to-guess name, because anyone who knows it can read the alerts. `NTFY_SERVER` changes the server (default `https://ntfy.sh`).

If `SG_USERNAME` or `SG_PASSWORD` is missing, the bot stops at startup. If `TELEGRAM_BOT_TOKEN` or `TELEGRAM_CHAT_ID` is missing, the bot still runs but sends nothing.

# Telegram commands

| Command | What it does |
| --- | --- |
| `/status` | Screenshot and health report. |
| `/refresh` | Restarts the bot's browser and sends a report about a minute later. Use it when `/status` says the bot is blocked or stuck. |
| `/retry <campaign link>` | Keeps trying to save a spot on that campaign until it is saved, you are already entered, or it is no longer live. |
| `/watchall` | Does the same for every live campaign that is not already yours. |
| `/list` | Shows the campaigns being retried. |
| `/stop <campaign link>` or `/stop all` | Stops retrying. |

A spot is only requested while the campaign shows one open. After 5 refusals in a row the bot waits 30 seconds before trying that campaign again. The list survives restarts.
