import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import test from "node:test";
import { ImapFlow, type MessageStructureObject } from "imapflow";
import { readHtmlSource } from "../src/html-source.ts";

type Range = {key:string, start:number, maxLength:number};
const html:MessageStructureObject = {part:"2", type:"text/html"};
function row(data:Buffer, origin?:number, key="2", uid=18) {
  return {uid, bodyParts:new Map([[key,data]]), partialOrigins:origin === undefined ? undefined : new Map([[key,origin]])};
}
function client(answer:(request:Range|string)=>unknown) {
  return {fetchOne:async (uid:string, query:{uid:boolean,bodyParts:[Range|string]}, options:object) => {
    assert.equal(uid,"18");
    assert.equal(query.uid,true);
    assert.deepEqual(options,{uid:true,binary:false});
    return answer(query.bodyParts[0]);
  }} as unknown as ImapFlow;
}

test("short nonterminal Yahoo ranges resume from the exact received offset through real IMAP BODY.PEEK", {timeout:5000}, async t => {
  const wire = Buffer.from("<p>Caf=E9</p>=\r\n<table><tr><td>Amount</td><td>$94</td></tr></table>");
  const positions:number[] = [];
  const server = createServer(socket => {
    socket.setEncoding("utf8");
    socket.write("* PREAUTH [CAPABILITY IMAP4rev1 NAMESPACE BINARY] Test inbox\r\n");
    let pending = "";
    socket.on("data", part => {
      pending += part;
      let boundary;
      while ((boundary = pending.indexOf("\r\n")) !== -1) {
        const line = pending.slice(0,boundary);
        pending = pending.slice(boundary+2);
        const space = line.indexOf(" "), tag = line.slice(0,space), command = line.slice(space+1);
        const send = (value:string) => socket.write(value+"\r\n");
        if (command === "CAPABILITY") send("* CAPABILITY IMAP4rev1 NAMESPACE BINARY");
        else if (command === "NAMESPACE") send('* NAMESPACE (("" "/")) NIL NIL');
        else if (command.startsWith("LIST ")) send('* LIST () "/" "INBOX"');
        else if (command.startsWith("EXAMINE ")) {
          send("* 1 EXISTS");
          send("* OK [UIDVALIDITY 10] Validity");
          send("* OK [UIDNEXT 19] Next");
        } else if (command.startsWith("UID FETCH 18 ")) {
          const match = command.match(/BODY\.PEEK\[2\]<(\d+)\.(\d+)>/);
          assert.ok(match,command);
          const start = Number(match[1]);
          positions.push(start);
          const data = wire.subarray(start,start+Math.min(13,Number(match[2])));
          socket.write(Buffer.concat([Buffer.from("* 1 FETCH (UID 18 BODY[2]<"+start+"> {"+data.length+"}\r\n"),data,Buffer.from(")\r\n")]));
        } else { send(tag+" BAD Unsupported"); continue; }
        send(tag+" OK Completed");
      }
    });
  });
  server.listen(0,"127.0.0.1"); await once(server,"listening");
  const imap = new ImapFlow({host:"127.0.0.1",port:(server.address() as AddressInfo).port,secure:false, doSTARTTLS:false,
    logger:false, disableAutoIdle:true,socketTimeout:2000});
  t.after(()=>{ imap.close(); server.close(); });
  await imap.connect();
  await imap.mailboxOpen("INBOX",{readOnly:true});
  const result = await readHtmlSource(imap,18,{...html, size:wire.length, encoding:"quoted-printable",parameters:{charset:"iso-8859-1"}},false,1024);
  assert.equal(result.status,"complete");
  assert.equal(result.text,"<p>Café</p><table><tr><td>Amount</td><td>$94</td></tr></table>");
  assert.equal(result.receivedWireBytes,wire.length);
  assert.equal(result.decodedBytes,Buffer.byteLength(result.text));
  assert.deepEqual(positions,[0,13,26,39,52,65]);
});

test("a whole small section recovers a missing origin, replacing the prefix before decoding", async () => {
  const text = "💰 minimum due 94";
  const data = Buffer.from(Buffer.from(text).toString("base64"));
  const calls:Array<string|number> = [];
  const imap = client(request=>{
    if (typeof request === "string") { calls.push(request); return row(data,undefined,"text"); }
    calls.push(request.start); assert.equal(request.key,"text");
    return row(data.subarray(0,8),undefined,"text");
  });
  const result = await readHtmlSource(imap,18,{...html,size:data.length,encoding:"base64"},true,1024);
  assert.deepEqual(calls,[0,8,"text"]);
  assert.deepEqual(result,{text,decodedBytes:Buffer.byteLength(text),status:"complete",expectedWireBytes:data.length,receivedWireBytes:data.length});
});

test("wrong UID, wrong offset, missing bytes or unexpected BINARY cannot complete or corrupt a prefix", async () => {
  const prefix = Buffer.from("begin");
  for (const invalid of [row(Buffer.from("wrong"),0),row(Buffer.from("wrong"),5,"2",999),row(Buffer.alloc(0),5),
    {...row(Buffer.from("wrong"),5),binaryParts:new Set(["2"])}]) {
    const imap = client(q => typeof q === "string" ? row(Buffer.from("short")) : q.start === 0 ? row(prefix,0) : invalid);
    const result = await readHtmlSource(imap,18,{...html,size:10},false,1024);
    assert.equal(result.status,"incomplete_fetch");
    assert.equal(result.text,"begin");
    assert.equal(result.receivedWireBytes,5);
  }
});

test("unknown size requires explicit positioned EOF; missing message remains unavailable", async () => {
  for (const explicit of [true,false]) {
    const imap = client(q => typeof q === "object" && q.start===0 ? row(Buffer.from("hello"),0) : row(Buffer.alloc(0),explicit ? 5 : undefined));
    const result = await readHtmlSource(imap,18,html,false,20);
    assert.equal(result.status,explicit ? "complete":"incomplete_fetch");
    assert.equal(result.expectedWireBytes,null); assert.equal(result.text,"hello");
  }
  const missing = await readHtmlSource(client(()=>false),18,{...html,size:20},false,20);
  assert.equal(missing.status,"unavailable"); assert.equal(missing.text,"");
});

test("source bounds preserve Unicode character boundaries and limit requests for tiny partials", async () => {
  const data = Buffer.from("hello💰world");
  const prefix = await readHtmlSource(client(()=>row(data,0)),18,{...html,size:data.length},false,8);
  assert.equal(prefix.status,"source_limit"); assert.equal(prefix.text,"hello"); assert.equal(prefix.decodedBytes,5);
  let calls=0;
  const counting = client(q=>{
    assert.notEqual(typeof q,"string","never ask for a whole unbounded section");
    calls++;
    return row(Buffer.from("x"),(q as Range).start);
  });
  const short = await readHtmlSource(counting,18,{...html,size:5_000_000},false,131072);
  assert.equal(calls,32); assert.equal(short.status,"incomplete_fetch"); assert.equal(short.receivedWireBytes,32);
});
