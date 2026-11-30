/**
 * Version history of the governed Process Charter (newest first), linking accepted proposals.
 */
import type { ProcessCharter } from "@/core/types";
import { Badge, EmptyState } from "@/components/ui";
import { formatDateTime } from "@/lib/format";

export function CharterChangelog({ charter }: { charter: ProcessCharter }) {
  if (charter.changelog.length === 0) return <EmptyState title="No changes recorded">The charter is at its initial version.</EmptyState>;
  const entries = [...charter.changelog].sort((a, b) => b.at.localeCompare(a.at) || b.version.localeCompare(a.version, undefined, { numeric: true }));
  return (
    <div className="table-wrap">
      <table className="table">
        <caption className="sr-only">Charter changelog: every published version, newest first, with the amendment behind it.</caption>
        <thead>
          <tr>
            <th scope="col">Version</th>
            <th scope="col">When</th>
            <th scope="col">Change</th>
            <th scope="col">Amendment</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((c, i) => (
            <tr key={`${c.version}-${i}`}>
              <td>
                <Badge tone={c.version === charter.version ? "accent" : "neutral"} keepCase>v{c.version}</Badge>
              </td>
              <td className="nowrap small">{formatDateTime(c.at)}</td>
              <td>{c.change}</td>
              <td>{c.proposalId ? <a href={`#proposal-${c.proposalId}`} className="mono small">{c.proposalId}</a> : <span className="muted">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
