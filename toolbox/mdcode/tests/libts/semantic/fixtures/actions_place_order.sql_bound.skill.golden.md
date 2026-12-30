---
name: "sales"
description: "Sales orders with customer attributes. Declares 1 action: PlaceOrder. Use when a request asks to change this data rather than only read it."
---

# sales

Sales orders with customer attributes

## What you can do here

Each action below has a reference page with the arguments it takes, the rules that gate it, and what it changes. Read the page for an action before you call it.

| Action | What it does | Reference |
| --- | --- | --- |
| `PlaceOrder` | Create an order for a customer | `references/place-order.md` |

## How this model wants to be used

Never invent an identifier. When you are given a name or a description where an action wants a key, ask the caller or read the store directly. Check every rule that gates an action before running it: when a rule says a write must not happen, refuse and explain why; when it says a person has to decide, say so and stop, because you cannot approve it yourself; when an advisory rule goes unmet, report both the change and the warning. Finish by saying what you changed.

## Finding a record

This skill offers writes, not reads. When you are given a name or a description where an action wants a key, the key has to come from somewhere else: ask the caller, or read the store directly. For a `sql` action, the caller or host executes the statements against the store. Verify the key before writing, and roll back the transaction if a statement matches no rows so a multi-statement action never commits partially.

To read the store directly:

```bash
gcloud spanner databases execute-sql d \
  --instance=i --project=p \
  --sql='SELECT ...'
```

Those are GoogleSQL statements. These tables are the whole of what there is to read, and the names to write in a statement are the table and column names below -- not the model's own names, which follow each column for cross-reference:

```
orders -> table orders
  column o_orderkey (String) = orders.o_orderkey
  column o_custkey (String) = orders.o_custkey
  column o_totalprice (String) = orders.o_totalprice
customer -> table customer
  column c_custkey (Integer) = customer.c_custkey. The customer's account number.
  column c_name (String) = customer.c_name
```

## Running an action

Everything above is true of this model wherever it is deployed. This section is not: it describes the binding this skill was generated from, which is profile `default`.

- Store: `p/i/d`
- Executor: `sql`

An agent that runs continuously should be handed these actions as tools by its own framework, which puts the action's guards to a judge before opening a transaction, and refuses rather than writing unchecked when it cannot settle one the model requires.

## What happens when you call one

Check every rule before opening a write transaction. When a rule requires refusing or escalating the call, stop without writing so the store stays unchanged.

Report every call in one of three states:

- **Applied.** The write landed. Say what changed.
- **Refused.** The write did not happen, and the reason says why. Repeat the reason plainly. If a person must decide, say so and stop. Never approve an escalation yourself or rephrase the request to get past a rule.
- **Unknown.** The write ran and the commit could not report its outcome. The write may or may not have landed. Do not retry: say that the outcome is unknown and what to check.

A call can also come back applied **and** carry warnings. That means the change landed and an advisory rule went unmet, or went unchecked. Report both the change and the warnings so the caller knows which rules did not hold.
