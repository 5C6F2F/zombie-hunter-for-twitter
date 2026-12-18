export const sleep = (time: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, time));

export function unreachable(msg?: string): never {
  if (msg) {
    throw new Error(`entered unreachable code: ${msg}`);
  } else {
    throw new Error(`entered unreachable code`);
  }
}

/** http(s) の URL だけを通す。インポートしたファイルに javascript: などが混ざっていても使わない */
export function parseWebURL(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/** URL にクエリパラメーターを足す。http(s) でなければ null */
export function withParam(
  baseURL: string,
  key: string,
  value: string,
): string | null {
  const url = parseWebURL(baseURL);
  if (!url) {
    return null;
  }
  url.searchParams.append(key, value);
  return url.toString();
}
