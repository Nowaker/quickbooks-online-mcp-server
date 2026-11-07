import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const createInvoice = jest.fn<(
  payload: Record<string, unknown>,
  callback: (error: Error | null, result: { readonly Id: string }) => void
) => void>((_payload, callback) => callback(null, { Id: 'fixture-invoice' }));

jest.unstable_mockModule('../../../src/clients/quickbooks-client', () => ({
  quickbooksClient: {
    authenticate: async () => undefined,
    getQuickbooks: () => ({ createInvoice }),
  },
}));

const { CreateInvoiceTool } = await import('../../../src/tools/create-invoice.tool');
const { createQuickbooksInvoice } = await import('../../../src/handlers/create-quickbooks-invoice.handler');

describe('create_invoice private note', () => {
  beforeEach(() => createInvoice.mockClear());

  it.each([
    { name: 'supplied', input: { private_note: 'saved-report:0e48b5a5-8bb4-45fe-b49b-e52b6bf76f83' }, expected: 'saved-report:0e48b5a5-8bb4-45fe-b49b-e52b6bf76f83' },
    { name: 'omitted', input: {}, expected: undefined },
  ])('maps a $name private note to the QuickBooks invoice payload', async ({ input, expected }) => {
    const params = CreateInvoiceTool.schema.parse({
      customer_ref: 'fixture-customer',
      line_items: [{ item_ref: 'fixture-item', qty: 2, unit_price: 125 }],
      ...input,
    });

    const result = await createQuickbooksInvoice(params);

    expect(result.isError).toBe(false);
    expect(createInvoice.mock.calls[0]?.[0]['PrivateNote']).toBe(expected);
  });
});
