import React from 'react';
import ReactDOM from 'react-dom/client';
import { RuntimeQueryProvider } from 'cairnly-runtime-bindings/react';

import { App } from './App';
import { RuntimePanelApp } from './RuntimePanelApp';
import { readWebviewBootstrap } from './webviewBootstrap';
import './globals.css';
import './styles.css';
import 'streamdown/styles.css';

const bootstrap = readWebviewBootstrap();
const root = bootstrap.kind === 'runtimePanel'
  ? <RuntimePanelApp initialTab={bootstrap.tab} />
  : <App />;

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RuntimeQueryProvider>
      {root}
    </RuntimeQueryProvider>
  </React.StrictMode>,
);
