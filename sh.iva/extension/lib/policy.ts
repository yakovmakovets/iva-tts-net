const allowed = {
  scope:["internal","external"], cost:["free","paid"], access:["private","public"],
} as const;
type Key = keyof typeof allowed;
export type Policy = { [K in Key]?: (typeof allowed)[K][number] };
export type Route = {scope?: string; cost?: string; access?: string; name:string; type:string};

export function restrict(p:Policy, attrs:Record<string, unknown>):Policy {
  const out:Record<string,string>={};
  for (const key of Object.keys(allowed) as Key[]) {
    const trusted = attrs["voice_"+key];
    const value = trusted === undefined ? p[key] : trusted;
    if (value === undefined) continue;
    if (typeof value!=="string" || !(allowed[key] as readonly string[]).includes(value) ||
        (p[key]!==undefined && p[key]!==value)) throw Error("invalid selection");
    out[key]=value;
  }
  return out as Policy;
}

export function labels(route: Route) {
  const cloud=route.type==="openrouter";
  return restrict({scope:route.scope,access:route.access,cost:route.cost ?? (cloud?"paid":undefined)} as Policy,
    cloud ? {voice_scope:"external",voice_access:"public"} : {});
}

export function eligible(route: Route, policy:Policy) {
  const tags=labels(route);
  return (Object.keys(allowed) as Key[]).every(key=>policy[key]===undefined || policy[key]===tags[key]);
}

export function describe(route: Route) {
  const {scope,cost,access}=labels(route);
  return route.name+" ("+[
    scope ? scope==="internal"?"внутренний":"внешний" : "провайдер не указан",
    access ? access==="private"?"приватный":"публичный" : "доступ не указан",
    cost ? cost==="paid"?"платный":"бесплатный" : "цена не указана",
  ].join(", ")+")";
}
