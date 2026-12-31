/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_QURANLAB_KEY?: string;
  readonly VITE_QURANLAB_DEV_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface Window {
  __RUNTIME_ENV__?: {
    VITE_QURANLAB_KEY?: string;
  };
}
