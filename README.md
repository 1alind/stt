# STT · MP3 to SRT for Termux

A local-network speech-to-text web app. Upload English MP3 files from any device on the same Wi-Fi, transcribe them on your Android phone, listen to the original audio, review the timestamped transcript, and download the SRT subtitles.

## Engine

- [whisper.cpp](https://github.com/ggml-org/whisper.cpp)
- OpenAI Whisper **small.en** English-only model
- CPU inference, entirely local after setup
- SRT output with timestamps
- Defaults to 2 CPU threads to reduce memory pressure on Android
- Live processing progress from whisper.cpp

## Install or upgrade

~~~
pkg install git
git clone https://github.com/1alind/stt.git
cd stt
bash install.sh
~~~

For an existing installation:

~~~
cd ~/stt
git pull
bash install.sh
~~~

The installer downloads the small.en model (about 466 MB) once. It keeps existing SRT files and skips downloading the model again if it is already present.

## Start

~~~
cd ~/stt
npm start
~~~

Open http://127.0.0.1:8787 on the phone, or use the Wi-Fi/LAN URL printed by the server on another device connected to the same network.

## Features

- English-only transcription
- Batch upload of up to 15 MP3 files (1 GB per file), processed one at a time
- One-click import of every MP3 in [nobies/myaudio/original_audio](https://huggingface.co/datasets/nobies/myaudio/tree/main/original_audio), downloaded directly by the phone and queued locally; downloads are streamed to disk, existing SRT/audio files are skipped, and the import continues server-side if the browser closes
- Automatically upload each generated SRT to `nobies/myaudio/original_audio/` beside its matching MP3
- Server-side duplicate check: existing SRTs are skipped before transcription
- Browser-independent queue: after the full batch uploads, transcription continues on the phone even if the browser tab closes
- Optional Discord webhook notification when the complete batch finishes, with success, skipped, and failed counts
- Upload and live transcription progress
- In-browser audio playback for each completed transcription
- Timestamped transcript text displayed in the page
- Individual downloadable SRT files
- Delete individual transcript history entries (also removes the paired saved MP3)
- Generated SRT files remain in **~/stt/data/srt**
- Original MP3 files are kept in **~/stt/data/audio** for playback
- No account, cloud API, or external transcription service

## Hugging Face SRT uploads

Create a Hugging Face access token with **write** permission at [Hugging Face token settings](https://huggingface.co/settings/tokens). Paste it into **Hugging Face uploads** on the local STT website and press **Save**. After each successful transcription, the matching SRT is uploaded to `nobies/myaudio/original_audio/` with the same base filename as the MP3.

The token is stored on the phone at `~/.config/stt/huggingface-token` with owner-only file permissions. It is not stored in GitHub or browser storage. Anyone who can access the local website can replace the saved token, so use a trusted private network.

## Discord notifications

Open the website, paste your Discord webhook URL into **Discord notifications**, and press **Save**. The server stores it privately on the phone at `~/.config/stt/discord-webhook` with owner-only file permissions. It is not sent to GitHub or displayed again in the website. Batch completion notifications include successful, skipped, and failed counts.

The app has no login, so use it only on a trusted private network. Anyone with access to the local website can change its webhook setting.

## Configuration

- **STT_PORT**: web server port (default 8787)
- **STT_THREADS**: Whisper CPU threads (default 2)
- **WHISPER_BIN**: custom whisper-cli path
- **WHISPER_MODEL**: custom GGML model path

Example:

~~~
STT_THREADS=3 npm start
~~~

## Notes

- The model is downloaded once; transcription works offline.
- The web server listens on all network interfaces. Use it only on a trusted private Wi-Fi network; there is no login or password.
- Keep Termux and the Node.js server running. Closing the browser after upload is safe; stopping/restarting the server interrupts the in-memory queue.
- MP3 files up to 1 GB are accepted.
- Original MP3 files are retained, so delete unwanted files from **~/stt/data/audio** to free storage.
- small.en is lighter and faster than medium.en, with a modest reduction in accuracy. Close other apps before long transcriptions.
