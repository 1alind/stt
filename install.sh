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
echo "[3/5] Building whisper.cpp (this can take a while)..."
cmake -B build -DWHISPER_BUILD_TESTS=OFF
cmake --build build --config Release -j2
echo "[4/5] Downloading English base model..."
if [ ! -f models/ggml-base.en.bin ]; then sh models/download-ggml-model.sh base.en; fi
echo "[5/5] Installing app dependencies..."
cd "$HOME/stt"
npm install
echo
echo "Installation complete."
echo "Start the app with: cd ~/stt && npm start"
