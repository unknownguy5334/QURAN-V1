FROM node:22-bookworm-slim

ENV PYTHON_EXECUTABLE=python3 \
    NODE_ENV=production \
    PORT=3000

# System runtime dependencies (FFmpeg + librsvg/fontconfig for SVG subtitle rendering, curl/bzip2 for micromamba)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    python3-venv \
    fonts-dejavu-core \
    fontconfig \
    ca-certificates \
    curl \
    bzip2 \
  && rm -rf /var/lib/apt/lists/*

# Install micromamba and build /opt/mfa-env with Python 3.11 + MFA 3.4.5 + Kalpy + Kaldi
RUN set -eu; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) mamba_arch="linux-64" ;; \
      aarch64|arm64) mamba_arch="linux-aarch64" ;; \
      *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    mkdir -p /opt/micromamba-bin; \
    curl -fsSL "https://github.com/mamba-org/micromamba-releases/releases/download/1.5.10-0/micromamba-${mamba_arch}.tar.bz2" \
      | tar -xj -C /opt/micromamba-bin bin/micromamba; \
    export MAMBA_ROOT_PREFIX=/opt/micromamba; \
    /opt/micromamba-bin/bin/micromamba create -y -p /opt/mfa-env -c conda-forge \
      python=3.11 montreal-forced-aligner=3.4.5 kalpy=0.10.6 kaldi=5.5.1172; \
    /opt/micromamba-bin/bin/micromamba clean --all --yes; \
    rm -rf /opt/micromamba /opt/micromamba-bin

# Download and verify Quran-Lab/mfa-quran-hafs acoustic model and dictionary during image build
RUN set -eu; \
    mkdir -p /opt/mfa-models/quran-hafs; \
    curl -fsSL "https://huggingface.co/Quran-Lab/mfa-quran-hafs/resolve/main/quran_hafs_acoustic.zip" -o /opt/mfa-models/quran-hafs/quran_hafs_acoustic.zip; \
    curl -fsSL "https://huggingface.co/Quran-Lab/mfa-quran-hafs/resolve/main/quran_hafs.dict" -o /opt/mfa-models/quran-hafs/quran_hafs.dict; \
    curl -fsSL "https://huggingface.co/Quran-Lab/mfa-quran-hafs/resolve/main/tokens.txt" -o /opt/mfa-models/quran-hafs/tokens.txt; \
    /opt/mfa-env/bin/python -c "\
import pathlib, shutil, zipfile, kalpy.models, kalpy.aligner; \
m = pathlib.Path('/opt/mfa-models/quran-hafs'); \
zf = zipfile.ZipFile(m / 'quran_hafs_acoustic.zip'); \
zf.extractall(m / '_extract'); \
zf.close(); \
src = m / '_extract' / 'model' if (m / '_extract' / 'model' / 'final.mdl').is_file() else m / '_extract'; \
assert (src / 'final.mdl').is_file(), 'final.mdl missing'; \
assert (src / 'tree').is_file(), 'tree missing'; \
shutil.move(str(src), str(m / 'acoustic')); \
shutil.rmtree(m / '_extract', ignore_errors=True); \
am = kalpy.models.AcousticModel(str(m / 'acoustic')); \
assert len(am.parameters.get('non_silence_phones', [])) > 0, 'empty non_silence_phones'; \
print('Verified Quran-Lab/mfa-quran-hafs AcousticModel and dictionary')"

WORKDIR /app
COPY package*.json ./
RUN npm install --no-audit --no-fund
COPY . .

# Install Python media helpers (Pillow + yt-dlp) cleanly in /opt/venv
RUN python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt yt-dlp
ENV PATH="/opt/venv/bin:/opt/mfa-env/bin:$PATH"

# Optional build-time key (server also injects runtime VITE_QURANLAB_KEY into served index.html)
ARG VITE_QURANLAB_KEY=""
ENV VITE_QURANLAB_KEY=${VITE_QURANLAB_KEY}
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

EXPOSE 3000
CMD ["npm", "start"]
