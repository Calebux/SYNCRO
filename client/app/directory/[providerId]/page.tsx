import Link from "next/link";
import { notFound } from "next/navigation";
import { DirectoryEntry, formatStroops, getDirectoryEntry } from "@/lib/provider-directory";

export default async function ProviderDirectoryDetail({ params }: { params: Promise<{ providerId: string }> }) {
  const { providerId } = await params;
  let provider: DirectoryEntry;
  try { provider = await getDirectoryEntry(providerId); } catch { notFound(); }

  return <main className="mx-auto min-h-screen w-full max-w-5xl px-5 py-12 sm:px-8">
    <Link href="/directory" className="text-sm font-medium text-muted-foreground hover:text-foreground">← Back to directory</Link>
    <header className="mt-8 border-b pb-8"><div className="flex flex-wrap items-start justify-between gap-4"><div><p className="text-sm font-semibold uppercase tracking-[0.2em] text-accent">Provider profile</p><h1 className="mt-2 text-4xl font-semibold tracking-tight">{provider.identity}</h1><p className="mt-3 max-w-2xl text-lg text-muted-foreground">{provider.description || "API provider"}</p></div><Link href={`/playground?providerId=${encodeURIComponent(provider.providerId)}`} className="inline-flex min-h-11 items-center rounded-md bg-primary px-5 text-sm font-medium text-primary-foreground">Try in playground</Link></div><div className="mt-5 flex flex-wrap gap-2">{provider.categories.map((category) => <span key={category} className="rounded-full bg-muted px-3 py-1 text-sm">{category}</span>)}</div></header>
    <section className="grid gap-5 py-8 sm:grid-cols-4" aria-label="Provider statistics"><Stat label="Uptime" value={`${provider.stats.uptime.toFixed(1)}%`} /><Stat label="Routes" value={String(provider.stats.routeCount)} /><Stat label="Calls (30 days)" value={provider.stats.callsLast30Days.toLocaleString()} /><Stat label="Avg. response" value={`${provider.stats.avgResponseTimeMs} ms`} /></section>
    <section aria-labelledby="manifest-heading"><h2 id="manifest-heading" className="text-2xl font-semibold">Manifest and pricing</h2><p className="mt-2 text-sm text-muted-foreground">Use these published routes to prepare your integration.</p><div className="mt-5 overflow-x-auto rounded-xl border"><table className="w-full min-w-[600px] text-left text-sm"><caption className="sr-only">Published routes and pricing for {provider.identity}</caption><thead className="bg-muted"><tr><th scope="col" className="px-4 py-3 font-medium">Method</th><th scope="col" className="px-4 py-3 font-medium">Path</th><th scope="col" className="px-4 py-3 font-medium">Unit</th><th scope="col" className="px-4 py-3 font-medium">Price</th></tr></thead><tbody className="divide-y">{provider.sampleRoutes.map((route) => <tr key={`${route.method}-${route.pathPattern}`}><td className="px-4 py-3 font-mono text-xs">{route.method}</td><td className="px-4 py-3 font-mono text-xs">{route.pathPattern}</td><td className="px-4 py-3">{route.unit}</td><td className="px-4 py-3">{formatStroops(route.priceStroops)}</td></tr>)}</tbody></table></div></section>
    <section className="mt-8 rounded-xl border bg-card p-6" aria-labelledby="example-heading"><h2 id="example-heading" className="text-xl font-semibold">Example call</h2><pre className="mt-4 overflow-x-auto rounded-lg bg-muted p-4 text-sm"><code>{`curl -X ${provider.sampleRoutes[0]?.method || "GET"} \\n  https://api.syncro.app/api/v3/gateway/paid \\n  -H 'x-syncro-agent-id: YOUR_AGENT_ID' \\n  -d '{"providerId":"${provider.providerId}","path":"${provider.sampleRoutes[0]?.pathPattern || "/"}"}'`}</code></pre></section>
  </main>;
}

function Stat({ label, value }: { label: string; value: string }) { return <div><p className="text-sm text-muted-foreground">{label}</p><p className="mt-1 text-2xl font-semibold">{value}</p></div>; }
