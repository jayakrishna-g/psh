import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../../../src/renderer/src/globals.css';
import { Drawer, DrawerContent, DrawerTitle, DrawerTrigger } from '../../../src/renderer/src/ui/drawer';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../../src/renderer/src/ui/select';

// A right-hand drawer with a select in it (a time window).
function App() {
  const [open, setOpen] = useState(false);
  const [hours, setHours] = useState('24');
  Object.assign(window, { drawerTest: { hours: () => hours, open: () => open } });
  return <Drawer direction="right" open={open} onOpenChange={setOpen}>
    <DrawerTrigger render={<button type="button" />}>Open drawer</DrawerTrigger>
    <DrawerContent direction="right">
      <DrawerTitle>Drawer</DrawerTitle>
      <Select value={hours} onValueChange={(value) => setHours(String(value))}>
        <SelectTrigger aria-label="Time window"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="24">24 hours</SelectItem>
          <SelectItem value="48">48 hours</SelectItem>
        </SelectContent>
      </Select>
    </DrawerContent>
  </Drawer>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
