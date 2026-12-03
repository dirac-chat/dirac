import { QueryClient } from '@tanstack/react-query';

/** The app's one query cache, shared by every account: keys name the account. */
export const queryClient = new QueryClient();
