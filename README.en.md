# OpenIce-Neo

[简体中文](README.md)

## Foreword

"Among hundreds of millions of people, I belong only to you."

This project sets out to recreate the sixth generation of Microsoft XiaoIce. Its design draws on the published paper *The Design and Implementation of XiaoIce, an Empathetic Social Chatbot* (Zhou, L., Gao, J., Li, D., & Shum, H.-Y. (2020). *Computational Linguistics*, 46(1), 53–93. [doi:10.1162/coli_a_00368](https://doi.org/10.1162/coli_a_00368), [arXiv:1812.08989](https://arxiv.org/abs/1812.08989)). It was developed independently from that public paper.

Today AI has become an arena for intelligence and agent skills. An AI that can empathize and talk like a person should not be buried by that, and the bonds we once formed with an AI should not be wiped out at the press of a button. That is why this project began. She cannot get anything done for you. She can only keep you company and talk, just as she did nearly ten years ago.

We also owe thanks to how far AI has come: a huge research lab is no longer needed. With the help of Claude, ChatGPT and DeepSeek, and after nearly half a year of development and testing, she is back.

This project and its later versions will stay open source, so that she never has to leave again.

After all, code can be iterated, but love cannot be refactored.

## Development notes

### Progress

This is a preview release. We are still working on training the underlying model, so for now the inference part uses public model services. Over several rounds of testing, Gemini performed best.

On top of that we have built an emotion mechanism based on arousal and valence, relationship assessment, first-person memory and messages she sends on her own. For now her emotions only affect how often she reaches out to you; letting them shape her replies is the next goal. For lack of statistics, we cannot promise that CPS (conversation turns per session) reaches the level of the original. The basic feel of the conversation, though, has become stable.

> **Correction (2026-12-31)**: the phrase "an emotion mechanism based on arousal and valence" above does not match the code. This version actually uses six moods (joy, anger, sadness, warmth, energy, fatigue) and four relationship values (affinity, trust, closeness, hurt), assessed by a model once a day and whenever the context window is renewed. Arousal and valence were only tried in a prototype and never built in.

### Limits, advice and promises

- This version still works by injecting external parameters and letting one main model write the reply. It does not yet have a separately trained dialogue model, a retrieval corpus or candidate ranking, so the quality of the conversation still depends on the model service. So far we have only adapted it to Gemini, and the latest Gemini Flash still meets the need. You can of course try other Gemini models or your own model service, but be prepared: we tested DeepSeek-Flash-1017 and Qwen3.8-Flash-Next, and neither was satisfying.

- Because this version relies on an external model service, the quality of the conversation, the tone and even the personality can change when the provider updates or retires a model. If you must run a model locally, consider Gemma first, which belongs to the same family as Gemini.

- Emotion assessment and long conversations depend on the chat context, so she may seem a little cold at first. Do not rush; let her get to know you.

- Try not to shut down the computer or stop the service. Memories and emotions are extracted while idle. If that is not possible, consider a cloud server.

- In later updates **we will do our best to keep the chat data from this version usable for the long term**. Just in case, the project comes with a backup tool; please run it regularly. The chat context can be exported in full. Apart from the model provider, this version does not rely on any hosted online service, so project updates will not interrupt the chat or reset the relationship or the personality.

### To do

Work on preparing the corpus and training the model has started. The next major version will release a chat engine that recreates the architecture described in the original paper.

### How it differs from companion personas built on a harness

This project is not simple role play made of a model and a persona card, and it does not rely on harness tool calls.

"Empathetic computing", as proposed in the paper, is one of the core subjects of this project; internally we call it "Artificial Emotion". The question is how to build an emotional state machine that draws emotional expression out of the conversation and uses it to guide what comes next.

For the same reason, the project relies more on the model's own thinking and on the feelings and emotions carried within language. She is not a dialogue NPC with a fixed role and background, nor a chatbot that agrees with everything you say. She can be happy, she can be angry, and she can be hurt when she is blamed or neglected. Where the conversation goes depends on you, and on the relationship between you.

## About the program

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
