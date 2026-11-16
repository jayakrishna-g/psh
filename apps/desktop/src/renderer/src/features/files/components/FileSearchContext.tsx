import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

const FileSearchContext = createContext({
  open: false,
  setOpen: (_open: boolean) => {},
});

export function FileSearchProvider({
  children,
  initialOpen = false,
}: {
  children: ReactNode;
  initialOpen?: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  const value = useMemo(() => ({ open, setOpen }), [open]);
  return (
    <FileSearchContext.Provider value={value}>
      {children}
    </FileSearchContext.Provider>
  );
}

export const useFileSearch = () => useContext(FileSearchContext);
