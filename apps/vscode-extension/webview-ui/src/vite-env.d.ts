/// <reference types="vite/client" />

declare function acquireVsCodeApi(): {
  postMessage: (message: unknown) => void;
  getState: <T>() => T | undefined;
  setState: <T>(value: T) => T;
};
