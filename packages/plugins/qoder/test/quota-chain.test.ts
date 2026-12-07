import { it, expect } from "vitest";
import Fastify from "fastify";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QoderAuthService } from "../src/auth-service";
import { registerQoderAdminRoutes } from "../src/admin-routes";

it("projects real upstream envelopes through engine, auth service and both site routes with connection generations", async () => {
 const root=await mkdtemp(join(tmpdir(),"qoder-quota-chain-"));
 const app=Fastify();const services:QoderAuthService[]=[];let calls:string[]=[];
 let envelope:any={displayMode:"qoder",qoderUsage:{userQuota:{total:100,used:20,remaining:70},dedicatedResourcePackages:[
  {name:"Same",total:10000,used:1,remaining:9999,available:true,expiresAt:"2100-01-01T00:00:00Z"},
  {name:"Same",total:10000,used:10000,remaining:0,available:true,expiresAt:"2100-01-02T00:00:00Z"},
  {name:"bad",total:100,used:0,expiresAt:1e17},{name:"bad",total:100,used:0,available:"false"}]}};
 let config:any={Providers:[]};
 const credential={access:"test-key",refresh:"test-key",expires:Date.now()+3600000,uid:"test-user",email:"test@example.com",name:"Test",accountId:"test@example.com",machineId:"test-machine",pat:"pt-test-key"};
 try {
  for(const site of ["qoder","qoder-cn"] as const){
   await writeFile(join(root,site+"-credentials.json"),JSON.stringify({version:1,credential,models:[],hiddenModels:[]}),{mode:0o600});
   const service=new QoderAuthService({site,host:{configDir:root,readRawConfig:async()=>structuredClone(config),readConfig:async()=>structuredClone(config),writeConfig:async(c:any)=>{config=c},reloadRuntime:async()=>{},getDirectDispatcher:()=>undefined} as any,
    fetch:async(input:any)=>{
     const url=String(input);calls.push(url);
     if(url.includes("/me/usage"))return Response.json(envelope);
     if(url.endsWith("/jobToken/exchange"))return Response.json({token:"test-key",expires_in:3600000});
     if(url.endsWith("/userinfo"))return Response.json({user_id:"new-user",email:"new@example.com",name:"New"});
     throw Error("Unexpected route");
    }});
   services.push(service);registerQoderAdminRoutes(app,service,site);
  }
  const request=async(path:string,method:"GET"|"POST"="POST")=>{const r=await app.inject({url:path,method,headers:{host:"localhost:3456"}});expect(r.statusCode).toBe(200);return r.json()};
  const s=await request("/api/qoder/status","GET");const u=await request("/api/qoder/usage");
  expect(u.connectionId).toBe(s.connectionId);expect(u.connectionId).toMatch(/^[a-f0-9]{32}$/);expect(u.pools).toHaveLength(3);expect(u.pools[0].remaining).toBe(70);expect(u.pools.slice(1).map((p:any)=>p.remaining)).toEqual([9999,0]);
  const cn=await request("/api/qoder/cn/usage");expect(cn.connectionId).not.toBe(u.connectionId);expect(calls.some(url=>url.startsWith("https://openapi.qoder.com.cn/"))).toBe(true);
  await services[0].disconnect();await services[0].connectPAT("pt-test-key");
  envelope={displayMode:"qoder",qoderUsage:{dedicatedResourcePackages:[{total:100,used:0,available:"false"}]}};
  const after=await request("/api/qoder/usage");expect(after.connectionId).not.toBe(u.connectionId);expect(after.pools).toEqual([]);expect(after.windows).toEqual([]);
  await services[0].noteUpstreamError({code:"qoder_reauth_required"});const expired=await request("/api/qoder/usage");expect(expired.known).toBe(false);expect(expired.pools).toEqual([]);
 }finally{for(const s of services)await s.disconnect().catch(()=>{});await app.close();await rm(root,{recursive:true,force:true});}
});
