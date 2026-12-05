# STT · MP3 to SRT for Termux

A local-network speech-to-text web app. Upload one or more English MP3 files from any device on the same Wi-Fi, transcribe them on your Android phone, then download the generated SRT subtitles.

## Engine

- [whisper.cpp](https://github.com/ggml-org/whisper.cpp)
- OpenAI Whisper **base.en** English-only model
- CPU inference, entirely local after setup
- SRT output with timestamps

## Install on Termux

\`\`\`bash
pkg install git
git clone https://github.com/1alind/stt.git
cd stt
bash install.sh
\`\`\`

The installer builds whisper.cpp and downloads the base.en model. The first installation needs internet and can take a while.

## Start

\`\`\`bash
cd ~/stt
npm start
\`\`\`

The server prints the local Wi-Fi URL, for example:

\`http://192.168.1.19:8787\`

Open that address on another phone, tablet, or computer connected to the same Wi-Fi. Keep Termux running while the app is in use.

## Features

- Multiple MP3 uploads, processed one at a time
- English-only transcription
- Individual downloadable SRT files
- Generated SRT files remain in \`~/stt/data/srt\`
- Uploads are removed after transcription
- No account, cloud API, or external transcription service

## Configuration

Optional environment variables:

- \`STT_PORT\`: web server port (default \`8787\`)
- \`STT_THREADS\`: Whisper CPU threads (default \`4\`)
- \`WHISPER_BIN\`: custom whisper-cli path
- \`WHISPER_MODEL\`: custom GGML model path

Example:

\`\`\`bash
STT_PORT=8999 STT_THREADS=4 npm start
\`\`\`

## Notes

- The model is downloaded once. Transcription itself works offline.
- The web server listens on all network interfaces so devices on the same LAN can connect. Use it only on a trusted private Wi-Fi network; there is no login or password.
- MP3 files up to 1 GB are accepted.
- The first build compiles whisper.cpp on the phone and may take several minutes.
