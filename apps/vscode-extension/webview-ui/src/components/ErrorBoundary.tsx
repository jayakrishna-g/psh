import React from 'react';
import { AlertTriangle } from 'lucide-react';

import type { WebviewToHostMessage } from '../../../shared/protocol';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';

type ErrorBoundaryProps = {
  onPostMessage: (message: WebviewToHostMessage) => void;
  children: React.ReactNode;
};

type ErrorBoundaryState = {
  hasError: boolean;
  error: Error | null;
};

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error(
      '[Cairnly ErrorBoundary] UI crash caught.\n' +
      `Error: ${error.message}\n` +
      `Stack: ${error.stack ?? 'N/A'}\n` +
      `Component: ${info.componentStack ?? 'N/A'}`,
    );
  }

  private handleRestart = () => {
    this.props.onPostMessage({ type: 'restartRuntime' });
    this.setState({ hasError: false, error: null });
  };

  private handleDismiss = () => {
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex-1 flex items-center justify-center p-6">
          <Card className="max-w-[320px] text-center">
            <CardContent className="flex flex-col items-center gap-3 pt-7 pb-7 px-6">
              <div className="flex items-center justify-center w-10 h-10 rounded-full bg-destructive/[0.14]">
                <AlertTriangle size={20} className="text-destructive" />
              </div>
              <h2 className="m-0 text-base font-semibold">Something went wrong</h2>
              <p className="m-0 text-muted-foreground text-sm leading-relaxed">
                {this.state.error?.message || 'An unexpected error occurred in the UI.'}
              </p>
              <div className="flex gap-2">
                <Button variant="outline" onClick={this.handleDismiss} className="rounded-full px-4">
                  Try Again
                </Button>
                <Button onClick={this.handleRestart} className="rounded-full px-4">
                  Restart Runtime
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      );
    }

    return this.props.children;
  }
}
