# Embedded Quran-Lab/mfa-quran-hafs Worker

This worker provides sub-word (phoneme + word) forced alignment for Hafs Quranic recitation using [Quran-Lab/mfa-quran-hafs](https://huggingface.co/Quran-Lab/mfa-quran-hafs) on Montreal Forced Aligner 3.4.5 (`kalpy.aligner.KalpyAligner` + Kaldi 5.5.1172).

## Single-Container Architecture

MFA Quran Hafs runs strictly inside the same application container as the Node.js backend:

- Python + MFA environment: `/opt/mfa-env` (`/opt/mfa-env/bin/python`)
- Acoustic model & pronunciation dictionary: `/opt/mfa-models/quran-hafs` (`quran_hafs_acoustic.zip`, extracted `acoustic/`, `quran_hafs.dict`, `tokens.txt`)
- Local IPC: `server/src/mfa-client.ts` spawns and supervises `workers/mfa/server.py` on loopback `127.0.0.1:3001` with no public URL and no external authentication token or environment variables required.

Both the Python environment and the Quran-Lab/mfa-quran-hafs model assets are installed and verified at image build time in the root `/Dockerfile`.
