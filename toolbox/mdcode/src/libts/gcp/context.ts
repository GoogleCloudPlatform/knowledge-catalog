// Context variables for GCP API requests
//

import * as cp from 'child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const GCLOUD_PROJECT_CMD = 'gcloud -q config get-value project';
const GCLOUD_LOCATION_CMD = 'gcloud -q config get-value compute/region';
const GCLOUD_TOKEN_CMD = 'gcloud -q auth application-default print-access-token';

declare const __KCMD_VERSION__: string | undefined;

function resolveDefaultUserAgent(): string {
  if (typeof __KCMD_VERSION__ === 'string' && __KCMD_VERSION__) {
    return `google-cloud-kcmd/${__KCMD_VERSION__}`;
  }
  try {
    let dir = __dirname;
    for (let i = 0; i < 6; i++) {
      const candidate = path.join(dir, 'package.json');
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        if (
          typeof parsed?.version === 'string' &&
          parsed.version &&
          (parsed.name === '@google-cloud/kcmd' ||
            parsed.name === '@google-cloud/kcmd-semantic')
        ) {
          return `google-cloud-kcmd/${parsed.version}`;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Fall back to unversioned product token if package metadata is unavailable.
  }
  return 'google-cloud-kcmd';
}

export const DEFAULT_USER_AGENT = resolveDefaultUserAgent();

// Runs a gcloud command that prints one value, and throws `missing` when it
// prints none, as gcloud does for a property that is not set.
function gcloudValue(command: string, missing: string): string {
  const value = cp.execSync(command).toString().trim();
  if (!value) throw new Error(missing);
  return value;
}

function gcloudToken(): string {
  return gcloudValue(
    GCLOUD_TOKEN_CMD,
    'gcloud returned no access token. Sign in with ' +
      '`gcloud auth application-default login`.',
  );
}

export class ApiContext {
  readonly userAgent: string;
  private _project: string | undefined;
  private _location: string | undefined;
  private _token: string;

  // A project or location left undefined is read from the gcloud configuration
  // when it is first used.
  constructor(
    project: string | undefined,
    location: string | undefined,
    token: string,
    userAgent: string = DEFAULT_USER_AGENT,
  ) {
    this._project = project;
    this._location = location;
    this._token = token;
    this.userAgent = userAgent || DEFAULT_USER_AGENT;
  }

  get project(): string {
    return this._project ??= gcloudValue(
      GCLOUD_PROJECT_CMD,
      'No default project is set in gcloud. Set one with ' +
        '`gcloud config set project <project-id>`.',
    );
  }

  get location(): string {
    return this._location ??= gcloudValue(
      GCLOUD_LOCATION_CMD,
      'No default region is set in gcloud. Set one with ' +
        '`gcloud config set compute/region <region>`.',
    );
  }

  get token(): string {
    return this._token;
  }

  log(message: string, data?: any) {
    if (process.env.GCP_LOG) {
      console.log(`[GCP_LOG] ${message}`, data ? JSON.stringify(data) : '');
    }
  }

  static default(): ApiContext {
    // Creates an ApiContext instance using gcloud configuration. Only the token
    // is needed up front, since most commands name their project and location.
    return new ApiContext(undefined, undefined, gcloudToken());
  }

  refresh() {
    this._token = gcloudToken();
  }
}
