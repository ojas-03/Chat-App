/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** API origin for production builds, e.g. `https://chat.example.com`; empty = same origin. */
  readonly VITE_API_BASE_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
