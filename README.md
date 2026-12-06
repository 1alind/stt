# STT · MP3 to SRT for Termux

A local-network speech-to-text web app. Upload English MP3 files from any device on the same Wi-Fi, transcribe them on your Android phone, then download the generated SRT subtitles.

## Engine

- [whisper.cpp](https://github.com/ggml-org/whisper.cpp)
- OpenAI Whisper **medium.en** English-only model
- CPU inference, entirely local after setup
- SRT output with timestamps
- Defaults to 2 CPU threads to reduce memory pressure on Android

## Install or upgrade

```bash
pkg install git
git clone https://github.com/1alind/stt.git
cd stt
bash install.sh
```

For an existing installation, update the app and install the larger model:

```bash
cd ~/stt
git pull
bash install.sh
```

The installer downloads the medium.en model (about 1.5 GB) once. It keeps existing SRT files and skips downloading the model again if it is already present.

## Start

```bash
cd ~/stt
npm start
```

Open `http://127.0.0.1:8787` on the phone, or use the Wi-Fi/LAN URL printed by the server on another device connected to the same network.

## Features

- English-only transcription
- Multiple MP3 uploads, processed one at a time
- Individual downloadable SRT files
- Generated SRT files remain in `~/stt/data/srt`
- Uploaded MP3 files are removed after transcription
- No account, cloud API, or external transcription service

## Configuration

- `STT_PORT`: web server port (default `8787`)
- `STT_THREADS`: Whisper CPU threads (default `2`)
- `WHISPER_BIN`: custom whisper-cli path
- `WHISPER_MODEL`: custom GGML model path

Example:

```bash
STT_THREADS=3 npm start
```

## Notes

- The model is downloaded once; transcription works offline.
- The web server listens on all network interfaces. Use it only on a trusted private Wi-Fi network; there is no login or password.
- MP3 files up to 1 GB are accepted.
- medium.en is much more demanding than base.en. Processing will be slower and may fail if Android runs low on available RAM. Close other apps before long transcriptions.
