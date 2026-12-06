#!/data/data/com.termux/files/usr/bin/bash
set -e
cd "$HOME"

echo "[1/5] Installing build tools..."
pkg update -y
pkg install -y git cmake clang make nodejs-lts

echo "[2/5] Preparing whisper.cpp..."
if [ ! -d "$HOME/stt/whisper.cpp/.git" ]; then
  mkdir -p "$HOME/stt"
  git clone https://github.com/ggml-org/whisper.cpp.git "$HOME/stt/whisper.cpp"
else
  git -C "$HOME/stt/whisper.cpp" pull --ff-only
fi

cd "$HOME/stt/whisper.cpp"
if [ ! -x build/bin/whisper-cli ]; then
  echo "[3/5] Building whisper.cpp..."
  cmake -B build -DWHISPER_BUILD_TESTS=OFF
  cmake --build build --config Release -j2
else
  echo "[3/5] Existing whisper.cpp build found; skipping rebuild."
fi

echo "[4/5] Downloading English medium model (about 1.5 GB)..."
if [ ! -s models/ggml-medium.en.bin ]; then
  sh models/download-ggml-model.sh medium.en
else
  echo "medium.en model already exists; skipping download."
fi

echo "[5/5] Installing app dependencies..."
cd "$HOME/stt"
npm install

echo
echo "Installation complete. Default model: Whisper medium.en"
echo "Start with: cd ~/stt && npm start"
