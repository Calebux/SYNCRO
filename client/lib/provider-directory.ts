export type DirectoryRoute = {
  method: string;
  pathPattern: string;
  unit: string;
  priceStroops: number;
  description?: string;
};

export type DirectoryEntry = {
  providerId: string;
  identity: string;
  mode: "staging" | "production";
  description?: string;
  categories: string[];
  acceptedAssets: string[];
  stats: {
    routeCount: number;
    uptime: number;
    callsLast30Days: number;
    avgResponseTimeMs: number;
  };
  sampleRoutes: DirectoryRoute[];
  contact?: { website?: string; email?: string; discord?: string; twitter?: string };
  listedAt: string;
};

type DirectoryResponse = { data: DirectoryEntry[] };
type DirectoryEntryResponse = { data: DirectoryEntry };

function apiBase(): string {
  return process.env.NEXT_PUBLIC_API_URL || process.env.NEXT_PUBLIC_API_BASE || "http://localhost:3001";
}

async function request<T>(path: string): Promise<T> {
  const response = await fetch(`${apiBase()}${path}`, { cache: "no-store" });
  if (!response.ok) throw new Error("The provider directory is temporarily unavailable.");
  return response.json() as Promise<T>;
}

export async function listDirectory(): Promise<DirectoryEntry[]> {
  const response = await request<DirectoryResponse>("/api/v3/directory?limit=100");
  return response.data;
}

export async function getDirectoryEntry(providerId: string): Promise<DirectoryEntry> {
  const response = await request<DirectoryEntryResponse>(
    `/api/v3/directory/${encodeURIComponent(providerId)}`,
  );
  return response.data;
}

export function formatStroops(stroops: number): string {
  return `${(stroops / 10_000_000).toFixed(stroops % 10_000_000 === 0 ? 0 : 4)} XLM`;
}
