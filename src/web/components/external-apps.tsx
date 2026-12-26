import { createContext, useContext, type ReactNode } from 'react';
import type { Connection } from '../../shared/contracts';
import { usePageData } from '../hooks/use-page-data';

const AppConnections = createContext<Connection[] | null | undefined>(undefined);

export function ExternalApps({ children }: { children: ReactNode }) {
  const { data } = usePageData<Connection[]>('/api/apps');
  return <AppConnections.Provider value={data}>{children}</AppConnections.Provider>;
}

export function useAppConnections() {
  return useContext(AppConnections);
}
