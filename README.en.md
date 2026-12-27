# OpenIce-Neo

[简体中文](README.md)

A Chinese-speaking chat companion that runs on your own computer. You give the AI a name; she remembers what you talked about, keeps a diary, and sometimes messages you first. The interface, the persona and the documentation are in Chinese.

Chats, memories and the diary are stored on your machine. The thinking is not done there: **every reply sends chat content to a model service**. Google's Gemini is recommended; any OpenAI-compatible service, including a model on your own computer, also works.

## What you need

- A computer that can stay on: Windows, macOS or Linux.
- [Node.js](https://nodejs.org/en/download) 24 or newer, or Docker.
- An API key for a model service. Not needed for a model on your own computer. Gemini keys come from [Google AI Studio](https://aistudio.google.com/apikey); there is a free tier.

## Run it

1. On the [releases page](https://github.com/NGF-ME/OpenIce-Neo/releases), download `openice-neo-<version>.zip` from the newest release (not "Source code") and unpack it.
2. Open a terminal and `cd` into the unpacked folder, the one that contains `src`.
3. Run:

   ```
   node src/server.mjs
   ```

The terminal prints a link with a one-time setup code. Open it in a browser and follow the steps on the page. There are no packages to install.

With Docker, run this in step 3 instead. The link is in the log:

```
docker compose up -d --build
docker compose logs openice
```

To change the code, get the source with `git clone https://github.com/NGF-ME/OpenIce-Neo.git`. It runs the same way.

To have an agent do it, give it this repository and ask it to follow [AGENTS.md](AGENTS.md). Type the key into the terminal yourself; do not paste it into the chat with the agent.

## Good to know

- **Privacy.** With a free Gemini key, Google uses what you send and what comes back to improve its products, and people may review it. Do not discuss anything sensitive with a free key. In the EEA, Switzerland and the UK the data rules for paid services apply. See [Google's terms](https://aistudio.google.com/docs/terms).
- **Access token.** Only this computer can connect by default. An access token is optional but recommended. Without one, anyone who can reach the address can read the chats and write in your name. Leave it out only when something else already protects the address, such as a VPN, Cloudflare Zero Trust or a reverse proxy with a login.
- **Usage.** The longer you chat, the more text goes out with every reply. Keep an eye on usage with a paid key.
- **Neglect is off by default.** Staying away or not answering her messages does not hurt her mood or your relationship. Whether to turn this on can only be chosen during the first setup and cannot be changed later.
- **HTTPS.** The server speaks plain HTTP. Do not expose it to the internet without a reverse proxy or VPN that adds encryption.
- **One user.** No accounts; the web page and the API share one conversation.
- **The persona card refers to the user as "he".** There is no setting for this yet.
- **Web search** is experimental, off by default, and only works with Gemini. Google bills it as a paid service.

## Documentation (in Chinese)

[Deployment](docs/DEPLOY.md) · [Configuration](docs/CONFIGURATION.md) · [Privacy](docs/PRIVACY.md) · [Images and audio with other services](docs/MULTIMODAL.md) · [Status and limits](docs/STATUS.md) · [API](docs/API.md) · [Architecture](docs/ARCHITECTURE.md)

## License

[Apache-2.0](LICENSE), copyright NGF-ME. See [NOTICE](NOTICE) for trademarks. This is an independent project, not affiliated with Microsoft, XiaoIce or Google.
