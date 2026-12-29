// Run against a fresh checked V2 stack (rule 22). Setup switches the seeded job live itself.
// Authenticate once and reuse the stored browser session at both viewport sizes.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { loopbackState } from "./test/browser-session.mjs";
// Copied from V2-BH1 (3e9fad3b), pending its merge; only the DB import path changes.
function v2Origin() {
  const origin = process.env.V2_TEST_ORIGIN;
  assert.ok(origin, "V2_TEST_ORIGIN must name the launcher's HTTPS phone origin");
  const url = new URL(origin);
  // As browser-session.mjs: plain HTTP only on loopback with V2_TEST_LOOPBACK=1 (the CI browser jobs).
  const loopback = process.env.V2_TEST_LOOPBACK === "1" && url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  assert.ok(url.protocol === "https:" || loopback, "V2_TEST_ORIGIN must use HTTPS for Secure session cookies, or plain HTTP on loopback");
  return url.origin;
}

async function launchV2Browser() {
  return chromium.launch({ executablePath: process.env.V2_TEST_CHROMIUM });
}

// K5A #929 at 7560b597: one page sign-in, then enter practice with its CSRF token.
async function signInOnce(browser, { jobTitle = "Occupied-home kitchen splashback and hall decorating" } = {}) {
  const origin = v2Origin();
  let context;
  let step = "create context";
  try {
    context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    step = "open sign-in";
    await page.goto(`${origin}/sign-in`);
    step = "request code";
    await page.getByLabel("Fictional email address").fill("builder@jobguard-v2.invalid");
    await page.getByLabel("What do you want to do?").selectOption("signin");
    await page.getByRole("button", { name: "Request code" }).click();
    const code = page.getByTestId("fixture-code");
    await expect(code).toHaveText(/^[0-9]{8}$/u);
    await page.getByLabel("Eight-digit code").fill(await code.textContent());
    step = "verify code";
    const [verified] = await Promise.all([
      page.waitForResponse(`${origin}/api/auth/verify`),
      page.getByRole("button", { name: "Verify code" }).click(),
    ]);
    assert.equal(verified.status(), 200, "Code verification must succeed");
    const { csrfToken } = await verified.json();
    assert.ok(typeof csrfToken === "string" && csrfToken, "Verification must return a CSRF token");
    step = "finish sign-in navigation";
    await page.waitForURL(url => !url.pathname.startsWith("/sign-in"));
    await page.waitForLoadState("load");
    step = "enter practice";
    await page.evaluate(async token => {
      const response = await fetch("/api/auth/practice", {
        method: "POST", headers: { "content-type": "application/json", "x-csrf-token": token },
        body: JSON.stringify({ version: "linked-practice-company.v1", action: "enter" }),
      });
      if (!response.ok) throw new Error(`practice:${response.status}`);
    }, csrfToken);
    step = "find seeded job";
    const { DEMO_TENANT_ID } = await import("../../packages/db/dist/index.js");
    const jobs = await page.evaluate(async tenantId => {
      const response = await fetch(`/api/jobs?tenantId=${tenantId}`);
      if (!response.ok) throw new Error(`jobs:${response.status}`);
      return (await response.json()).jobs;
    }, DEMO_TENANT_ID);
    const jobId = jobs.find(job => job.title.includes(jobTitle))?.id;
    assert.ok(jobId, `The seeded job must appear in Jobs: ${jobTitle}`);
    step = "save session";
    return { origin, storageState: loopbackState(await context.storageState()), csrfToken, jobId };
  } catch (cause) {
    const error = new Error(`V2 browser session failed at ${step}`, { cause });
    error.name = "V2BrowserSessionError";
    throw error;
  } finally {
    await context?.close();
  }
}

async function v2Context(browser, storageState, width) {
  return browser.newContext({ viewport: { width, height: 900 }, ignoreHTTPSErrors: true, storageState });
}

const seededJobTitle="Occupied-home kitchen splashback and hall decorating";
let browser,origin,storageState;
before(async()=>{
 browser=await launchV2Browser();
 let csrfToken,jobId;
 ({origin,storageState,csrfToken,jobId}=await signInOnce(browser,{jobTitle:seededJobTitle}));
 // The tray only offers live jobs. On a fresh stack the seeded job is accepted, so switch it live
 // with the same practice call F6T uses. A repeat of the switch returns the same activation.
 const context=await v2Context(browser,storageState,1280);
 try{
  const page=await context.newPage();await page.goto(origin+"/inbound-mail");
  const status=await page.evaluate(async({jobId,csrfToken})=>{
   const response=await fetch(`/api/jobs/${jobId}/quotes/activation`,{method:"POST",
    headers:{"content-type":"application/json","x-csrf-token":csrfToken},
    body:JSON.stringify({version:"practice-activation-command.v1",commandId:crypto.randomUUID(),scenario:"no_charge"})});
   return response.status;
  },{jobId,csrfToken});
  assert.equal(status,200,"switching the seeded job live must succeed");
 }finally{await context.close();}
});
after(async()=>{await browser?.close();});
for(const width of [360,1280])test(`K6A tray, K6B files and manual dismissal at ${width}px`,async()=>{
 const context=await v2Context(browser,storageState,width);
 try{
  const page=await context.newPage();await page.goto(origin+"/inbound-mail");
  const main=page.getByRole("main");
  await expect(main.getByRole("heading",{name:"Forwarded merchant mail"})).toBeVisible();
  await expect(main.getByRole("heading",{name:"Mail tray"})).toBeVisible();
  const createAddress=main.getByRole("button",{name:"Create inbound address",exact:true});
  if(await createAddress.count())await createAddress.click();
  const catchInvoice=main.getByRole("button",{name:"Catch practice mail",exact:true});
  await expect(catchInvoice).toBeEnabled({timeout:15000});
  const subject=`Unknown sender ${width} ${Date.now()}`;
  await main.getByLabel("Sender",{exact:true}).fill("unknown@jobguard-v2.invalid");
  await main.getByLabel("Subject",{exact:true}).fill(subject);
  await expect(catchInvoice).toBeEnabled({timeout:15000});
  await catchInvoice.click();
  const card=main.getByRole("article").filter({has:page.getByRole("heading",{name:subject})});
  await expect(card.getByText("Needs a job",{exact:true})).toBeVisible();
  const choose=card.getByLabel("Choose a job");
  await expect(choose.locator("option",{hasText:seededJobTitle})).toHaveCount(1);
  await choose.selectOption({label:(await choose.locator("option",{hasText:seededJobTitle}).textContent()).trim()});
  await card.getByRole("button",{name:"File to job",exact:true}).click();
  await expect(card.getByText("Filed",{exact:true})).toBeVisible();
  await expect(card.getByRole("link",{name:"Open supplier documents and three-way check"})).toBeVisible();
  await page.reload();await expect(main.getByRole("article").filter({has:page.getByRole("heading",{name:subject})}).getByText("Filed",{exact:true})).toBeVisible();
  // K6B: a file whose bytes don't match its type is refused, kept nowhere and waits with the reason.
  const attachmentSubject=subject+" attachment";
  const fileInput=main.getByLabel("Attach a file (optional, PDF or photo, 10 MB at most)");
  await main.getByLabel("Subject",{exact:true}).fill(attachmentSubject);
  await fileInput.setInputFiles({name:"notes.pdf",mimeType:"application/pdf",buffer:Buffer.from("not really a PDF")});
  await expect(catchInvoice).toBeEnabled({timeout:15000});
  await catchInvoice.click();
  const held=main.getByRole("article").filter({has:page.getByRole("heading",{name:attachmentSubject,exact:true})});
  await expect(held.getByText("Held: The file's contents don't match its type",{exact:true})).toBeVisible();
  await expect(held.getByRole("button",{name:"File to job",exact:true})).toHaveCount(0);
  // CW-35: Dismiss hides the mail and offers Undo for 10 seconds; Undo brings it back unchanged, and the dismiss is
  // only saved once Undo closes.
  await held.getByRole("button",{name:"Dismiss",exact:true}).click();
  await expect(held).toHaveCount(0);
  await expect(main.getByTestId("undo-bar")).toContainText("dismissed.");
  await main.getByTestId("undo-bar").getByRole("button",{name:"Undo",exact:true}).click();
  await expect(held.getByText("Held: The file's contents don't match its type",{exact:true})).toBeVisible();
  await held.getByRole("button",{name:"Dismiss",exact:true}).click();
  await expect(held.getByText("Dismissed",{exact:true})).toBeVisible({timeout:30000});
  // A whole PDF is kept, can be downloaded to check, and is filed as an invoice to the chosen job.
  const fileSubject=subject+" file";
  await main.getByLabel("Subject",{exact:true}).fill(fileSubject);
  const pdf=Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n% K6B browser ${width} ${Date.now()}\n%%EOF\n`);
  await fileInput.setInputFiles({name:"merchant-invoice.pdf",mimeType:"application/pdf",buffer:pdf});
  await expect(catchInvoice).toBeEnabled({timeout:15000});
  await catchInvoice.click();
  const kept=main.getByRole("article").filter({has:page.getByRole("heading",{name:fileSubject,exact:true})});
  await expect(kept.getByText("Needs a job",{exact:true})).toBeVisible();
  await expect(kept.getByText(/File: merchant-invoice\.pdf · PDF · 1 KB/u)).toBeVisible();
  const [download]=await Promise.all([page.waitForEvent("download"),kept.getByRole("link",{name:"Download to check it"}).click()]);
  assert.equal(download.suggestedFilename(),"merchant-invoice.pdf");
  assert.deepEqual(Buffer.from(await (await download.createReadStream()).toArray().then(chunks=>Buffer.concat(chunks))),pdf);
  const keptChoose=kept.getByLabel("Choose a job");
  await keptChoose.selectOption({label:(await keptChoose.locator("option",{hasText:seededJobTitle}).textContent()).trim()});
  await expect(kept.getByLabel("It is")).toHaveValue("invoice");
  await kept.getByRole("button",{name:"File to job",exact:true}).click();
  await expect(kept.getByText("Filed",{exact:true})).toBeVisible();
  await expect(kept.getByRole("link",{name:"Type the figures from this file"})).toBeVisible();
  assert.equal(await main.evaluate(element=>element.scrollWidth<=element.clientWidth && element.getBoundingClientRect().right<=innerWidth),true);
  // Outside review (V7): a second file filed to the same job afterwards, so the first is no longer the newest. Its link
  // must still lead to its own editor, whose own download is the first file, not the second.
  const secondSubject=subject+" second file";
  await main.getByLabel("Subject",{exact:true}).fill(secondSubject);
  const secondPdf=Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n% K6B browser second ${width} ${Date.now()}\n%%EOF\n`);
  await fileInput.setInputFiles({name:"merchant-credit.pdf",mimeType:"application/pdf",buffer:secondPdf});
  await expect(catchInvoice).toBeEnabled({timeout:15000});
  await catchInvoice.click();
  const secondKept=main.getByRole("article").filter({has:page.getByRole("heading",{name:secondSubject,exact:true})});
  const secondChoose=secondKept.getByLabel("Choose a job");
  await secondChoose.selectOption({label:(await secondChoose.locator("option",{hasText:seededJobTitle}).textContent()).trim()});
  await secondKept.getByRole("button",{name:"File to job",exact:true}).click();
  await expect(secondKept.getByText("Filed",{exact:true})).toBeVisible();
  // The link leads to this file's own editor on the job's supplier documents, where the builder types its figures.
  const link=kept.getByRole("link",{name:"Type the figures from this file"});
  const anchor=new URL(await link.getAttribute("href"),"https://fictional.invalid").hash.slice(1);
  assert.match(anchor,/^supplier-document-[0-9a-f-]{36}$/u);
  const secondAnchor=new URL(await secondKept.getByRole("link",{name:"Type the figures from this file"}).getAttribute("href"),"https://fictional.invalid").hash.slice(1);
  assert.notEqual(secondAnchor,anchor);
  await link.click();
  const forwardedFacts=page.locator("article.supplier-facts").filter({hasText:"Forwarded file. Download this file"});
  const confirmedFacts=forwardedFacts.filter({has:page.getByTestId("supplier-confirmed-revision")});
  const open=forwardedFacts.filter({hasNot:page.getByTestId("supplier-confirmed-revision")});
  const typing=page.locator(`article.supplier-facts[id="${anchor}"]`);
  await expect(typing).toBeVisible({timeout:60000});
  await expect(page.locator(`article.supplier-facts[id="${secondAnchor}"]`)).toBeVisible();
  const openBefore=await open.count(), confirmedBefore=await confirmedFacts.count();
  const [own]=await Promise.all([page.waitForEvent("download"),typing.getByRole("link",{name:"Download this file"}).click()]);
  assert.equal(own.suggestedFilename(),"merchant-invoice.pdf");
  assert.deepEqual(Buffer.from(await (await own.createReadStream()).toArray().then(chunks=>Buffer.concat(chunks))),pdf);
  const confirmButton=typing.getByRole("button",{name:"Confirm supplier document"});
  await expect(confirmButton).toBeDisabled();
  await typing.getByLabel("Quantity").fill("2");
  await typing.getByLabel("Unit price (£)").fill("45.00");
  await typing.getByLabel("Net total (£)").fill("90.00");
  await expect(confirmButton).toBeEnabled();
  await confirmButton.click();
  await expect(confirmedFacts).toHaveCount(confirmedBefore+1,{timeout:60000});
  await page.reload();
  await expect(confirmedFacts).toHaveCount(confirmedBefore+1,{timeout:60000});
  await expect(open).toHaveCount(openBefore-1);
  await expect(typing.getByText("Entered by you",{exact:true})).toBeVisible();
  await expect(typing.getByTestId("supplier-invoice-net")).toHaveText("£90.00");
  await expect(page.locator(`article.supplier-facts[id="${secondAnchor}"]`).getByTestId("supplier-confirmed-revision")).toHaveCount(0);
 }finally{await context.close();}
});
