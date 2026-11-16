import { createContext } from 'react';

/** Whether the reply an inline page sits in is still streaming: a page that appears then fades in. */
export const InlineHtmlLiveContext = createContext(false);
