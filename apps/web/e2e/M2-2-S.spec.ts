import { openLineMore } from "./helpers/line-more";
import{expect,test}from"@playwright/test";import{openReview,startWatchdogJob}from"./helpers/capture-journey";test.setTimeout(180_000);const V=async(page:any,id:string,value:string)=>expect.poll(async()=>page.getByTestId(id).textContent(),{timeout:45_000}).toBe(value);const X=async(page:any,text:string)=>expect(page.getByText(text,{exact:true})).toBeVisible();
test("ingests generated materials-B documents and appends actual receipts",async({page,context},testInfo)=>{await openReview(page);for(const n of["Protect room","Prepare walls","Paint walls","Finish trim","Clean site"])await page.getByRole("button",{name:`Accept ${n}`,exact:true}).click();await page.getByRole("button",{name:"Dismiss Replace shelves",exact:true}).click();await page.getByLabel("Dismissal reason Replace shelves").fill("Not needed");await page.getByLabel(/Answer Confirm disposal/u).fill("Builder removes waste");await page.getByRole("button",{name:"Confirm scope",exact:true}).click();await page.getByRole("button",{name:"Price the work",exact:true}).click();await startWatchdogJob(page);const jobId=(await page.locator(".quote-editor").getAttribute("data-job-id"))!;await page.getByLabel("SKU",{exact:true}).fill(`MAT-B-${testInfo.project.name}`);await page.getByRole("button",{name:"Save agreed price and material",exact:true}).click();await V(page,"required-material-net","£200.00");await page.getByLabel("Order unit price (£)",{exact:true}).fill("20.00");await page.getByRole("button",{name:"Preview proposed order",exact:true}).click();await V(page,"order-price-difference","£0.00");const supplierPanel=page.locator("#supplier-documents"),select=supplierPanel.locator("select").nth(0);await select.selectOption("materials-B-delivery");await page.getByRole("button",{name:"Import generated document",exact:true}).click();await V(page,"delivery-ordered","10 each");await V(page,"delivery-delivered","10 each");await V(page,"delivery-accepted","8 each");await V(page,"delivery-rejected","0 each");await V(page,"delivery-missing","2 each");await select.selectOption("materials-B-invoice");await page.getByRole("button",{name:"Import generated document",exact:true}).click();await V(page,"supplier-document-status","Ready for review");await V(page,"supplier-debt-recognized","£0.00");await supplierPanel.locator("select").nth(1).selectOption("fixture_mail");await page.getByRole("button",{name:"Import generated document",exact:true}).click();await X(page,"Possible duplicate — review the original");await V(page,"supplier-invoice-identities","1");await V(page,"supplier-debt-recognized","£0.00");await page.getByRole("button",{name:"Record later delivery",exact:true}).click();await V(page,"goods-receipt-count","2");await page.reload();await V(page,"delivery-accepted","9 each");await V(page,"delivery-missing","1 each");await V(page,"delivery-later-delivered","1 each");const second=await context.newPage();await second.goto(`/jobs/${jobId}#supplier-documents`);await V(second,"goods-receipt-count","2");await select.selectOption("corrupt");await supplierPanel.locator("select").nth(1).selectOption("picker");await page.getByRole("button",{name:"Import generated document",exact:true}).click();await X(page,"Corrupt document");await V(page,"supplier-document-status","Ready for review");await expect(page.getByText("Practice sandbox — synthetic data; nothing is sent or charged",{exact:true})).toBeVisible();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBe(true);await page.screenshot({path:`test-results/M2-2-S-${testInfo.project.name}.png`,fullPage:true})});

// Fictional receipt totals include rejected stock; a refusal leaves the position intact.
test("refuses over-delivery with rejected stock and keeps a normal later delivery", async ({page}, testInfo) => {await openReview(page);for(const n of["Protect room","Prepare walls","Paint walls","Finish trim","Clean site"])await page.getByRole("button",{name:`Accept ${n}`,exact:true}).click();await page.getByRole("button",{name:"Dismiss Replace shelves",exact:true}).click();await page.getByLabel("Dismissal reason Replace shelves").fill("Not needed");await page.getByLabel(/Answer Confirm disposal/u).fill("Builder removes waste");await page.getByRole("button",{name:"Confirm scope",exact:true}).click();await page.getByRole("button",{name:"Price the work",exact:true}).click();await startWatchdogJob(page);const jobId=(await page.locator(".quote-editor").getAttribute("data-job-id"))!;await page.getByLabel("SKU",{exact:true}).fill(`MAT-B-${testInfo.project.name}`);await page.getByRole("button",{name:"Save agreed price and material",exact:true}).click();await V(page,"required-material-net","£200.00");await page.getByLabel("Order unit price (£)",{exact:true}).fill("20.00");await page.getByRole("button",{name:"Preview proposed order",exact:true}).click();await V(page,"order-price-difference","£0.00");const supplierPanel=page.locator("#supplier-documents"),select=supplierPanel.locator("select").nth(0);await select.selectOption("materials-B-delivery");await page.getByRole("button",{name:"Import generated document",exact:true}).click();await V(page,"delivery-ordered","10 each");await V(page,"delivery-delivered","10 each");await V(page,"delivery-accepted","8 each");await V(page,"delivery-rejected","0 each");await V(page,"delivery-missing","2 each");
  const receipt = async (accepted: string, rejected: string, expectedRevision: number) => page.evaluate(async ({jobId, accepted, rejected, expectedRevision}) => {
    const response = await fetch(`/api/jobs/${jobId}/supplier-documents/receipts`, {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({version:"goods-receipt.v1", commandId:crypto.randomUUID(), accepted, rejected, expectedRevision})});
    return {status:response.status, body:await response.json()};
  }, {jobId, accepted, rejected, expectedRevision});
  expect(await receipt("9", "2", 1)).toEqual({status:400, body:{code:"ORDER_DELIVERY_EXCEEDS_ORDERED"}});
  await page.reload();
  await V(page,"goods-receipt-count","1");
  await V(page,"delivery-accepted","8 each");
  expect((await receipt("9", "0", 1)).status).toBe(200);
  await page.reload();
  await V(page,"goods-receipt-count","2");
  await V(page,"delivery-delivered","9 each");
  await V(page,"delivery-accepted","9 each");
  await V(page,"delivery-later-delivered","1 each");
});


test("refuses fixture intake above the order before recording any delivery", async ({page}, testInfo) => {
  await openLineMore(page, "Replace shelves");
  await openReview(page);for(const n of["Protect room","Prepare walls","Paint walls","Finish trim","Clean site"])await page.getByRole("button",{name:`Accept ${n}`,exact:true}).click();await page.getByRole("button",{name:"Dismiss Replace shelves",exact:true}).click();await page.getByLabel("Dismissal reason Replace shelves").fill("Not needed");await page.getByLabel(/Answer Confirm disposal/u).fill("Builder removes waste");await page.getByRole("button",{name:"Confirm scope",exact:true}).click();await page.getByRole("button",{name:"Price the work",exact:true}).click();await startWatchdogJob(page);const jobId=(await page.locator(".quote-editor").getAttribute("data-job-id"))!;await page.getByLabel("SKU",{exact:true}).fill(`MAT-B-${testInfo.project.name}`);await page.getByRole("button",{name:"Save agreed price and material",exact:true}).click();await V(page,"required-material-net","£200.00");await page.locator("#purchase-orders").getByLabel("Quantity",{exact:true}).fill("9.999999");await page.getByLabel("Order unit price (£)",{exact:true}).fill("20.00");await page.getByRole("button",{name:"Preview proposed order",exact:true}).click();await V(page,"order-preview-quantity","9.999999");
  const supplierPanel = page.locator("#supplier-documents");
  await supplierPanel.locator("select").nth(0).selectOption("materials-B-delivery");
  await supplierPanel.getByRole("button", {name:"Import generated document", exact:true}).click();
  await expect(supplierPanel.locator('[role="alert"]')).toContainText("ORDER_DELIVERY_EXCEEDS_ORDERED");
  await expect(page.getByTestId("goods-receipt-count")).toHaveCount(0);
  await V(page,"supplier-document-identities","0");
  await page.reload();
  await expect(page.getByTestId("goods-receipt-count")).toHaveCount(0);
  await V(page,"supplier-document-identities","0");
  await page.locator("#purchase-orders").getByLabel("Quantity",{exact:true}).fill("10");
  await page.getByRole("button",{name:"Preview changed order",exact:true}).click();
  await V(page,"order-preview-quantity","10");
  await supplierPanel.locator("select").nth(0).selectOption("materials-B-delivery");
  await supplierPanel.getByRole("button",{name:"Import generated document",exact:true}).click();
  await V(page,"goods-receipt-count","1");
  await V(page,"delivery-ordered","10 each");
  await V(page,"delivery-delivered","10 each");
  await V(page,"delivery-accepted","8 each");
  await V(page,"delivery-missing","2 each");
});
