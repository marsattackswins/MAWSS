import { Skeleton } from "@journal/components/ui/skeleton";

/**
 * The console's frame, painted while its page bundle arrives. The admin link
 * from the journal then reacts on the first frame instead of after the page
 * chunk and data are ready.
 */
export default function Loading() {
  return (
    <div role="status" aria-label="Loading Operations Console" className="min-h-dvh lg:flex">
      <aside className="hidden w-[180px] shrink-0 flex-col border-r bg-card/50 lg:flex">
        <div className="flex h-14 items-center border-b px-4">
          <Skeleton className="h-5 w-24" />
        </div>
        <div className="space-y-1 p-2">
          {Array.from({ length: 8 }).map((_, index) => (
            <Skeleton key={index} className="h-8 w-full" />
          ))}
        </div>
      </aside>
      <div className="min-w-0 flex-1">
        <div className="flex min-h-14 items-center border-b px-4">
          <Skeleton className="h-4 w-40" />
        </div>
        <div className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6">
          {Array.from({ length: 6 }).map((_, index) => (
            <Skeleton key={index} className="h-28 rounded-xl" />
          ))}
        </div>
      </div>
      <span className="sr-only">Loading…</span>
    </div>
  );
}
