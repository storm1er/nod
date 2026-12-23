import { lazy } from 'react';

export const FeedbackDialog = lazy(() =>
  import('./feedback').then((m) => ({ default: m.FeedbackDialog })),
);
