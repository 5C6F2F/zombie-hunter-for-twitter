// 本物の新UIに返す作り物の応答（tools/x_api.py）を、X のプログラムが求める形に整える。
// X は、サーバーに求める項目の定義（Relay の artifact）をプログラムの中に持っている。
// 定義にある項目が応答にないと画面が壊れるので、定義をたどり、応答にある項目は写して、ない項目は null にする。
// 定義は、tools/x_web.py が X のファイルに書き足した zhDefinition() の呼び出しで受け取る。

type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | JsonObject;
type JsonObject = { readonly [key: string]: Json };
type FilledObject = { [key: string]: Filled };
type Filled = Json | FilledObject | FilledObject[];

type ArgumentDefinition = {
  readonly name: string;
  readonly defaultValue: Json;
};

type Argument =
  | {
    readonly kind: "Variable";
    readonly name: string;
    readonly variableName: string;
  }
  | { readonly kind: "Literal"; readonly name: string; readonly value: Json };

type Fragment = {
  readonly argumentDefinitions?: readonly ArgumentDefinition[];
  readonly selections?: readonly Selection[];
  readonly operation?: { readonly selections: readonly Selection[] };
};

type Selection =
  | {
    readonly kind: "ScalarField";
    readonly name: string;
    readonly alias?: string | null;
  }
  | {
    readonly kind: "LinkedField";
    readonly name: string;
    readonly alias?: string | null;
    readonly plural: boolean;
    readonly concreteType: string | null;
    readonly selections: readonly Selection[];
  }
  | {
    readonly kind: "InlineFragment";
    readonly type: string;
    readonly abstractKey?: string | null;
    readonly selections: readonly Selection[];
  }
  | { readonly kind: "TypeDiscriminator"; readonly abstractKey: string }
  | {
    readonly kind: "Condition";
    readonly condition: string;
    readonly passingValue: boolean;
    readonly selections: readonly Selection[];
  }
  | {
    readonly kind: "Defer" | "Stream";
    readonly selections: readonly Selection[];
  }
  | {
    readonly kind: "FragmentSpread";
    readonly args?: readonly Argument[] | null;
    readonly fragment: Fragment;
  }
  | {
    readonly kind: "RelayResolver" | "RelayLiveResolver";
    readonly fragment?: Fragment | null;
  }
  // 応答に含まれない、画面の中だけの項目
  | {
    readonly kind: "ClientExtension" | "LinkedHandle" | "ScalarHandle";
  };

type Operation = {
  readonly params: {
    readonly name: string;
    readonly providedVariables?: {
      readonly [name: string]: { readonly get: () => Json };
    };
  };
  readonly operation: {
    readonly argumentDefinitions: readonly ArgumentDefinition[];
    readonly selections: readonly Selection[];
  };
};

/** 操作の途中の、どの時点か */
type Moment = "menuOpened" | "unblocked";

type ServerResponse = {
  readonly data: JsonObject;
  readonly variables: JsonObject;
  /** この時点になるまで、応答を X のプログラムに渡さない */
  readonly holdUntil: Moment | null;
};

const isObject = (value: Filled | undefined): value is FilledObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 同じ id のデータは1つにまとめられるので、応答に id がなければ重ならないものを付ける */
const newId = (): string => `zh:${crypto.randomUUID()}`;

function fragmentVariables(
  { args, fragment }: Extract<Selection, { kind: "FragmentSpread" }>,
  variables: JsonObject,
): JsonObject {
  const defaults = (fragment.argumentDefinitions ?? [])
    .filter(({ name }) => !(name in variables))
    .map(({ name, defaultValue }) => [name, defaultValue]);
  const given = (args ?? []).map((arg) => [
    arg.name,
    arg.kind === "Variable" ? variables[arg.variableName] ?? null : arg.value,
  ]);
  return { ...variables, ...Object.fromEntries([...defaults, ...given]) };
}

/** 同じ項目が何度も定義に出てくるので、filled に書き足していく */
function fill(
  selections: readonly Selection[],
  data: JsonObject,
  variables: JsonObject,
  filled: FilledObject = {},
): FilledObject {
  for (const selection of selections) {
    switch (selection.kind) {
      case "ScalarField": {
        const key = selection.alias ?? selection.name;
        filled[key] ??= data[selection.name] ??
          (selection.name === "id" ? newId() : null);
        break;
      }
      case "LinkedField": {
        const key = selection.alias ?? selection.name;
        const value = data[key] ?? data[selection.name] ?? null;
        const previous = filled[key];
        const fillOne = (item: Json, base: Filled | undefined): FilledObject =>
          fill(
            selection.selections,
            { __typename: selection.concreteType, ...(item as JsonObject) },
            variables,
            isObject(base) ? base : {},
          );
        if (selection.plural) {
          const bases = Array.isArray(previous) ? previous : [];
          filled[key] = (Array.isArray(value) ? value : [])
            .map((item: Json, index) => fillOne(item, bases[index]));
        } else {
          filled[key] = value === null
            ? previous ?? null
            : fillOne(value, previous);
        }
        break;
      }
      case "InlineFragment": {
        const { abstractKey } = selection;
        if (
          abstractKey ? abstractKey in data : selection.type === data.__typename
        ) {
          if (abstractKey) {
            filled[abstractKey] = data[abstractKey] ?? null;
          }
          fill(selection.selections, data, variables, filled);
        }
        break;
      }
      case "TypeDiscriminator":
        if (selection.abstractKey in data) {
          filled[selection.abstractKey] = data[selection.abstractKey] ?? null;
        }
        break;
      case "Condition":
        if (
          Boolean(variables[selection.condition]) === selection.passingValue
        ) {
          fill(selection.selections, data, variables, filled);
        }
        break;
      case "Defer":
      case "Stream":
        fill(selection.selections, data, variables, filled);
        break;
      case "FragmentSpread": {
        const { fragment } = selection;
        fill(
          fragment.selections ?? fragment.operation?.selections ?? [],
          data,
          fragmentVariables(selection, variables),
          filled,
        );
        break;
      }
      case "RelayResolver":
      case "RelayLiveResolver":
        fill(selection.fragment?.selections ?? [], data, variables, filled);
        break;
    }
  }
  return filled;
}

function operationVariables(
  { params, operation }: Operation,
  variables: JsonObject,
): JsonObject {
  const defaults = operation.argumentDefinitions
    .map(({ name, defaultValue }) => [name, defaultValue]);
  const provided = Object.entries(params.providedVariables ?? {})
    .map(([name, provider]) => [name, provider.get()]);
  return {
    ...Object.fromEntries(defaults),
    ...Object.fromEntries(provided),
    ...variables,
  };
}

const operations = new Map<string, Operation>();

/** x_web.py が書き足した呼び出しで、定義ができるたびに呼ばれる。画面の部品用の定義も来るが、通信用のものだけを控える */
function receiveDefinition(definition: Partial<Operation> | undefined): void {
  if (definition?.params?.name && definition.operation) {
    operations.set(definition.params.name, definition as Operation);
  }
}

const parseOperationName = (url: string): string | null =>
  new URL(url, location.href).pathname
    .match(/\/graphql\/[\w-]+\/(\w+)$/)?.[1] ?? null;

const originalFetch = globalThis.fetch.bind(globalThis);

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const definitionTimeoutMs = 10000;

/** X は、応答を待つ間に定義を読み込むことがあるので、届くまで待つ */
async function waitForOperation(name: string): Promise<Operation> {
  const deadline = Date.now() + definitionTimeoutMs;
  while (Date.now() < deadline) {
    const operation = operations.get(name);
    if (operation) {
      return operation;
    }
    await sleep(20);
  }
  const message = `${name} の定義を受け取っていません（tools/x_web.py）`;
  // 例外は X のプログラムが受け止めるので、テストの記録に残るように出力もする
  console.error(message);
  throw new Error(message);
}

let hasUnblocked = false;

async function waitForMoment(moment: Moment): Promise<void> {
  const hasCome = {
    menuOpened: () => document.querySelector("[role='menu']") !== null,
    unblocked: () => hasUnblocked,
  }[moment];
  while (!hasCome()) {
    await sleep(20);
  }
  await originalFetch("/__mock/event", {
    method: "POST",
    body: JSON.stringify({ type: "rebuilt" }),
  });
}

async function fetchAndFill(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  const response = await originalFetch(input, init);
  hasUnblocked ||= url.endsWith("/blocks/destroy.json");
  const name = parseOperationName(url);
  if (!name || !response.ok) {
    return response;
  }
  const operation = await waitForOperation(name);
  const { data, variables, holdUntil }: ServerResponse = await response.json();
  if (holdUntil) {
    await waitForMoment(holdUntil);
  }
  return Response.json({
    data: fill(
      operation.operation.selections,
      data,
      operationVariables(operation, variables),
    ),
  });
}

Object.assign(globalThis, {
  zhDefinition: receiveDefinition,
  fetch: fetchAndFill,
});
