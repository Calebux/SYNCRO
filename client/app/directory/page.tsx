"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { DirectoryEntry, formatStroops, listDirectory } from "@/lib/provider-directory";

const ALL = "all";

export default function DirectoryPage() {
  const [providers, setProviders] = useState<DirectoryEntry[]>([]);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState(ALL);
  const [asset, setAsset] = useState(ALL);
  const [unit, setUnit] = useState(ALL);
  const [maxPrice, setMaxPrice] = useState("");
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    listDirectory().then((entries) => {
      setProviders(entries);
      setStatus("ready");
    }).catch(() => setStatus("error"));
  }, []);

  const categories = useMemo(
    () => [...new Set(providers.flatMap((provider) => provider.categories))].sort(),
    [providers],
  );
  const assets = useMemo(
    () => [...new Set(providers.flatMap((provider) => provider.acceptedAssets))].sort(),
    [providers],
  );
  const units = useMemo(
    () => [...new Set(providers.flatMap((provider) => provider.sampleRoutes.map((route) => route.unit)))].sort(),
    [providers],
  );

  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const ceiling = maxPrice === "" ? Infinity : Number(maxPrice) * 10_000_000;
    return providers.filter((provider) => {
      const matchesQuery = !normalized || [provider.identity, provider.description, ...provider.categories]
        .filter(Boolean).join(" ").toLowerCase().includes(normalized);
      const matchesCategory = category === ALL || provider.categories.includes(category);
      const matchesAsset = asset === ALL || provider.acceptedAssets.includes(asset);
      const matchesUnit = unit === ALL || provider.sampleRoutes.some((route) => route.unit === unit);
      const matchesPrice = maxPrice === "" || provider.sampleRoutes.some((route) => route.priceStroops <= ceiling);
      return matchesQuery && matchesCategory && matchesAsset && matchesUnit && matchesPrice;
    });
  }, [asset, category, maxPrice, providers, query, unit]);

  return (
    <main className="mx-auto min-h-screen w-full max-w-6xl px-5 py-12 sm:px-8">
      <header className="mb-10 max-w-3xl">
        <p className="mb-3 text-sm font-semibold uppercase tracking-[0.2em] text-accent">SYNCRO marketplace</p>
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Find an API provider</h1>
        <p className="mt-4 text-lg text-muted-foreground">
          Browse providers that have opted into the public directory. Compare routes, pricing, and reliability before you make a call.
        </p>
      </header>

      <section aria-labelledby="directory-filters" className="mb-8 rounded-xl border bg-card p-4 shadow-sm">
        <h2 id="directory-filters" className="sr-only">Search and filter providers</h2>
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-5">
          <label className="lg:col-span-2">
            <span className="mb-1 block text-sm font-medium">Search</span>
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Name, category, or description" className="h-10 w-full rounded-md border bg-background px-3 text-sm" />
          </label>
          <Filter label="Category" value={category} onChange={setCategory} options={categories} />
          <Filter label="Asset" value={asset} onChange={setAsset} options={assets} />
          <Filter label="Unit" value={unit} onChange={setUnit} options={units} />
        </div>
        <label className="mt-4 block max-w-xs">
          <span className="mb-1 block text-sm font-medium">Maximum price (XLM)</span>
          <input inputMode="decimal" type="number" min="0" value={maxPrice} onChange={(event) => setMaxPrice(event.target.value)} placeholder="Any price" className="h-10 w-full rounded-md border bg-background px-3 text-sm" />
        </label>
      </section>

      <div className="mb-4 flex items-center justify-between" aria-live="polite">
        <p className="text-sm text-muted-foreground">{status === "ready" ? `${filtered.length} provider${filtered.length === 1 ? "" : "s"}` : "Loading providers…"}</p>
      </div>
      {status === "error" ? <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-5">The provider directory is temporarily unavailable. Please try again later.</p> : null}
      {status === "ready" && filtered.length === 0 ? <p className="rounded-lg border bg-card p-8 text-center text-muted-foreground">No providers match those filters.</p> : null}
      <div className="grid gap-5 md:grid-cols-2">
        {filtered.map((provider) => <ProviderCard key={provider.providerId} provider={provider} />)}
      </div>
    </main>
  );
}

function Filter({ label, value, onChange, options }: { label: string; value: string; onChange: (value: string) => void; options: string[] }) {
  return <label><span className="mb-1 block text-sm font-medium">{label}</span><select value={value} onChange={(event) => onChange(event.target.value)} className="h-10 w-full rounded-md border bg-background px-3 text-sm"><option value={ALL}>All</option>{options.map((option) => <option key={option} value={option}>{option}</option>)}</select></label>;
}

function ProviderCard({ provider }: { provider: DirectoryEntry }) {
  const cheapest = provider.sampleRoutes.reduce((min, route) => Math.min(min, route.priceStroops), Infinity);
  return <article className="rounded-xl border bg-card p-6 shadow-sm transition-shadow hover:shadow-md">
    <div className="flex items-start justify-between gap-4">
      <div><h2 className="text-xl font-semibold">{provider.identity}</h2><p className="mt-1 text-sm text-muted-foreground">{provider.description || "API provider"}</p></div>
      <span className="rounded-full border px-2.5 py-1 text-xs font-medium">{provider.mode}</span>
    </div>
    <div className="mt-4 flex flex-wrap gap-2">{provider.categories.map((item) => <span key={item} className="rounded-full bg-muted px-2.5 py-1 text-xs">{item}</span>)}</div>
    <dl className="mt-5 grid grid-cols-3 gap-3 text-sm"><Metric label="Uptime" value={`${provider.stats.uptime.toFixed(1)}%`} /><Metric label="Routes" value={String(provider.stats.routeCount)} /><Metric label="From" value={Number.isFinite(cheapest) ? formatStroops(cheapest) : "—"} /></dl>
    <div className="mt-6 flex gap-3"><Link href={`/directory/${provider.providerId}`} className="inline-flex min-h-10 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground">View details</Link><Link href={`/playground?providerId=${encodeURIComponent(provider.providerId)}`} className="inline-flex min-h-10 items-center rounded-md border px-4 text-sm font-medium hover:bg-muted">Try in playground</Link></div>
  </article>;
}

function Metric({ label, value }: { label: string; value: string }) { return <div><dt className="text-xs text-muted-foreground">{label}</dt><dd className="mt-1 font-medium">{value}</dd></div>; }
