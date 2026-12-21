import { target } from './config.ts';

/** The fields Cobbler uses from one `api/issues/search` issue. */
export interface SonarIssue {
  key: string;
  /** Full rule key, e.g. `javascript:S7773`. */
  rule: string;
  /** `<projectKey>:<path>`, e.g. `shubhamsinalkar_expr-eval:src/functions.js`. */
  component: string;
  line?: number;
  message: string;
  severity?: string;
  type?: string;
}

export interface SonarRule {
  key: string;
  name: string;
  /** HTML description; empty when the API returned none. */
  html: string;
}

interface RawRule {
  key?: string;
  name?: string;
  htmlDesc?: string;
  mdDesc?: string;
  descriptionSections?: { key?: string; content?: string }[];
}

interface IssuesPage {
  total?: number;
  paging?: { pageIndex: number; pageSize: number; total: number };
  issues?: SonarIssue[];
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface SonarClientOptions {
  baseUrl?: string;
  projectKey?: string;
  organization?: string;
  /** Optional: the public web API answers without one. */
  token?: string;
  fetchFn?: FetchFn;
}

/** The API serves at most 10,000 results per search. */
const MAX_RESULTS = 10_000;
const PAGE_SIZE = 500;

export class SonarClient {
  readonly baseUrl: string;
  readonly projectKey: string;
  readonly organization: string;
  private readonly token: string | undefined;
  private readonly fetchFn: FetchFn;

  constructor(opts: SonarClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? target.sonarBaseUrl).replace(/\/+$/, '');
    this.projectKey = opts.projectKey ?? target.sonarProjectKey;
    this.organization = opts.organization ?? target.sonarOrganization;
    this.token = opts.token;
    this.fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
  }

  /** All open issues of the project, across pages. */
  async openIssues(): Promise<SonarIssue[]> {
    const out: SonarIssue[] = [];
    for (let page = 1; ; page++) {
      const body = await this.get<IssuesPage>('api/issues/search', {
        componentKeys: this.projectKey,
        resolved: 'false',
        ps: String(PAGE_SIZE),
        p: String(page),
      });
      const issues = body.issues ?? [];
      out.push(...issues);
      const total = body.paging?.total ?? body.total ?? out.length;
      if (issues.length === 0 || out.length >= Math.min(total, MAX_RESULTS)) return out;
    }
  }

  /**
   * The rule's name and, when the API returns one, its description as HTML.
   * Anonymous requests on SonarQube Cloud get the name only.
   */
  async rule(ruleKey: string): Promise<SonarRule> {
    const body = await this.get<{ rule?: RawRule }>('api/rules/show', {
      key: ruleKey,
      organization: this.organization,
    });
    const r = body.rule ?? {};
    const sections = (r.descriptionSections ?? []).map((s) => s.content ?? '').join('\n');
    const html = r.htmlDesc || sections || r.mdDesc || '';
    return { key: r.key ?? ruleKey, name: r.name ?? ruleKey, html };
  }

  /**
   * The quality gate of a pull request: `OK`, `ERROR`, or `NONE` while the
   * analysis has not finished. The endpoint answers without a token.
   */
  async gateStatus(prNumber: number): Promise<string> {
    const body = await this.get<{ projectStatus?: { status?: string } }>('api/qualitygates/project_status', {
      projectKey: this.projectKey,
      pullRequest: String(prNumber),
    });
    return body.projectStatus?.status ?? 'NONE';
  }

  private async get<T>(endpoint: string, params: Record<string, string>): Promise<T> {
    const url = `${this.baseUrl}/${endpoint}?${new URLSearchParams(params).toString()}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await this.fetchFn(url, { headers });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`SonarQube ${endpoint} answered ${res.status}: ${text.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  }
}

/** The repository path of an issue's component (`project:src/a.js` -> `src/a.js`). */
export function componentPath(component: string, projectKey: string = target.sonarProjectKey): string {
  const prefix = `${projectKey}:`;
  return component.startsWith(prefix) ? component.slice(prefix.length) : component;
}
