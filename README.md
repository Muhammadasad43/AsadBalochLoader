# LowfixBaloch Nexus

Facebook Messenger automation bot with a small web page for the cookies.
Commands work in **your own chat, other people's chats, and groups** — and the answer appears in the chat where you typed the command. Only messages **you** send are treated as commands. Commands are not case sensitive (`+HELP` = `+help`). The default prefix is `+`; change it with `+ChangePrefix`.

## Commands

| Command | What it does |
|---|---|
| `+Help` | Shows the command list (starts with *Welcome to LowfixBaloch Nexus Bot*) |
| `+Convo [ID] "message" <delay> [time]` | Repeats a message. No ID = this chat. No time = start now. |
| `+Convo Status` | Lists running convos |
| `+Stop Convo1` / `+Stop Convo all` | Stops convo 1 / all convos |
| `+Scheduler [ID] "message" <time>` | Sends one message at that time. No ID = this chat. |
| `+Scheduler Status` | Lists scheduled messages |
| `+Stop Scheduler1` / `+Stop Scheduler all` | Cancels one / all |
| `+TakeGroupID` | Lists every group you are in: name, member count, group ID |
| `+TakeInboxID` | Lists the people you chat with and their thread IDs (use the ID in `+Convo` / `+Scheduler`) |
| `+ChangePrefix <new>` | Changes the character commands start with, e.g. `+ChangePrefix .` then use `.Help`. Any symbol/digit/emoji (1-3 chars), no English letters. Saved across restarts. `+Help` shows the current prefix. |
| `+ChatGPT <question>` | Answers in the same chat. `+ChatGPT reset` clears the memory of that chat. |

Examples:

```
+Convo 18393838383847 "Hello mic testing!" 5s 3:26PM
+Convo "Hello" 2min
+Scheduler "Good morning" 7:30AM 30-Dec
```

* **Delay units:** `ms`/`millisecond`, `s`/`sec`/`second(s)`, `m`/`min`/`minute(s)`, `h`/`hour(s)`. Minimum delay is 1 second (change with `MIN_DELAY_MS`).
* **Times** are Pakistan time (PKT), 12-hour or 24-hour: `3:26PM`, `15:26`, `13:01PM` (= 1:01PM). A date can follow: `5:30PM 30-Dec`, `30-Dec-2027 5:30PM`, `tomorrow 9am`. A time that already passed today means tomorrow.
* The message cannot start with `+` (the bot would read its own message as a command).

## Deploy on Render

1. Push this folder to GitHub (see the Termux commands you were given).
2. Render → **New → Blueprint** → pick this repo. Render creates the web service and a free Postgres.
3. When asked, set **ADMIN_PASSWORD** (the password for the web page) and **OPENAI_API_KEY** (for `+ChatGPT`).
4. Open your Render URL, paste `appstate.json`, enter the admin password, press **Save & Connect**.
   The bot messages your own Messenger inbox: *Bot Connected Successfully ✅*.

Environment variables

| Name | Needed | Purpose |
|---|---|---|
| `ADMIN_PASSWORD` | yes | Password for saving/deleting cookies on the web page |
| `ENCRYPTION_KEY` | auto | Encrypts the cookies (Render generates it). Keep it; if it changes, paste the cookies again. |
| `DATABASE_URL` | auto | Postgres for cookies and running jobs. Without it a local file is used and everything is lost on restart. |
| `OPENAI_API_KEY` | for ChatGPT | API key (any OpenAI-compatible provider works) |
| `OPENAI_MODEL` | no | Default `gpt-4o-mini` — set a model your provider offers |
| `OPENAI_BASE_URL` | no | Default `https://api.openai.com/v1` |
| `MIN_DELAY_MS` | no | Smallest allowed convo delay (default 1000) |
| `MAX_CONVOS` | no | Convos at once (default 5) |

Free Render notes: the web service sleeps after ~15 minutes without visitors, which also stops the bot. Ping `https://YOUR-APP.onrender.com/health` every 5 minutes with UptimeRobot. Render's free Postgres expires after 30 days; make a new one then and paste the cookies again.

## Cookies (appstate.json)

Log in to Facebook in a browser, export the cookies as `appstate.json` with a cookie-export extension for fca/Messenger bots, and paste the file's content on the web page. They must include `c_user` and `xs`. Use a spare account: this works by emulating a browser session, which Meta's terms do not allow, and fast or bulk messaging can get an account restricted.

## Local run / tests

```
npm install
ADMIN_PASSWORD=choose-one npm start     # http://localhost:3000
npm test
```

## Several Facebook accounts (Multi-ID)

The bot can be connected to several Facebook accounts at once (default limit 5, change with `MAX_ACCOUNTS`).

* Open the dashboard, enter the **admin password** (asked on every page load), press the big **+**, paste the other account's cookies and press **Connect**.
* Only the admin can see which accounts are connected (display names), add accounts, or **Disconnect** one (this deletes its cookies and running jobs).
* Every account works on its own: commands typed from an account run on that account, and its Convo / Scheduler / BroadCast jobs, prefix and `+Convo Status` lists belong only to it. Saved messages (`+CPSave`) are shared by all accounts.
* An existing single-account setup is moved over automatically: that login becomes the first account, together with its prefix and running jobs.
* `/health/bot` is OK only while every connected account is online.
* Kept light for Render's free plan: accounts log in one after another at start-up, and all share one job engine.
