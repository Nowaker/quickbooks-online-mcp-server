import { createQuickbooksInvoice } from "../handlers/create-quickbooks-invoice.handler.js";
import { ToolDefinition } from "../types/tool-definition.js";
import { z } from "zod";

const toolName = "create_invoice";
const toolDescription = "Create an invoice in QuickBooks Online.";

const lineItemSchema = z.object({
  item_ref: z.string().min(1),
  qty: z.number().positive(),
  unit_price: z.number().finite().describe("Price per unit. Negative for a credit line, with a positive qty; the invoice total can't be negative."),
  amount: z.number().finite().optional(),
  description: z.string().optional(),
  tax_code_ref: z.string().min(1).optional(),
}).refine((line) => !line.amount || !line.unit_price || Math.sign(line.amount) === Math.sign(line.unit_price), {
  message: "amount and unit_price must have the same sign",
  path: ["amount"],
});

const toolSchema = z.object({
  customer_ref: z.string().min(1),
  line_items: z.array(lineItemSchema).min(1),
  doc_number: z.string().optional(),
  txn_date: z.string().optional(),
  private_note: z.string().optional().describe("Internal invoice note, such as an integration correlation ID."),
  sales_term_ref: z.string().min(1).optional(),
  due_date: z.string().date().optional(),
});

const toolHandler = async ({ params }: any) => {
  const response = await createQuickbooksInvoice(params);
  if (response.isError) {
    return { content: [{ type: "text" as const, text: `Error creating invoice: ${response.error}` }] };
  }
  return {
    content: [
      { type: "text" as const, text: `Invoice created successfully:` },
      { type: "text" as const, text: JSON.stringify(response.result, null, 2) },
    ],
  };
};

export const CreateInvoiceTool: ToolDefinition<typeof toolSchema> = {
  name: toolName,
  description: toolDescription,
  schema: toolSchema,
  handler: toolHandler,
}; 
