---
name: finance-data-analysis-advanced
description: Advanced protocol for financial data analysis, modeling, and valuation. Use for tasks beyond basic ratio review — building financial models, running scenario/sensitivity analysis, valuation (DCF, comps, precedent transactions), forensic/quality-of-earnings review, unit economics and cohort analysis, credit and liquidity risk assessment, or statistical analysis of financial time series. Triggers on requests like "build a DCF," "what's this company's implied valuation," "run a sensitivity table," "check for earnings quality red flags," "model our SaaS unit economics," or any request that goes past surface-level ratios into modeling, forecasting, or diligence.
---

# Finance Data & Analysis — Advanced

## Purpose
Go beyond describing what happened to modeling what could happen, valuing what something is worth, and diagnosing whether reported numbers can be trusted. This skill assumes competence with basic ratios and statements and focuses on the layer above: forecasting, valuation, risk quantification, and quality-of-earnings scrutiny. Rigor and explicit assumptions matter more than polish — every number that isn't a raw input should be traceable to a formula and a stated assumption.

## Analytical Framework Selection

Before building anything, classify the task so the right method is used — mismatched methodology is the most common source of misleading output:

| Task | Primary method | Use when |
|---|---|---|
| "What's this worth?" | DCF, comparable companies, precedent transactions | Valuation, M&A, fundraising |
| "What drove the change?" | Variance bridge / waterfall decomposition | Actual vs. budget, YoY analysis |
| "What could happen?" | Scenario analysis, sensitivity tables, Monte Carlo | Planning under uncertainty |
| "Can we trust these numbers?" | Quality of earnings (QoE), forensic ratios | Diligence, audit support, red-flag screening |
| "How healthy is the unit economics?" | Cohort analysis, LTV/CAC, contribution margin | SaaS/subscription/marketplace businesses |
| "Can they pay their debts?" | Credit analysis, liquidity/leverage stress test | Lending, credit risk, covenant review |
| "Is this trend real or noise?" | Statistical analysis (regression, seasonality decomposition) | Forecasting, KPI trend validation |

## 1. Valuation

### Discounted Cash Flow (DCF)
- Build unlevered free cash flow explicitly: `EBIT × (1 − tax rate) + D&A − CapEx − ΔNet Working Capital`.
- Forecast horizon: typically 5–10 years explicit, then terminal value. Never skip straight to terminal value without a converging growth/margin profile in the explicit period.
- **Terminal value** — use both methods and reconcile:
  - Gordon Growth: `TV = FCF_final × (1+g) / (WACC − g)` — sanity-check `g` against long-run GDP/inflation (rarely justify g > 3–4%).
  - Exit multiple: apply a peer-derived EV/EBITDA or EV/Revenue multiple to final-year metrics.
  - If the two methods diverge by more than ~20%, investigate why before picking one.
- **WACC**: `WACC = (E/V)×Re + (D/V)×Rd×(1−Tc)`. Derive `Re` via CAPM (`Rf + β×ERP`) rather than assuming a round number — state the risk-free rate, beta source, and equity risk premium used.
- Discount all cash flows and terminal value back to present at WACC; sum for Enterprise Value; bridge to Equity Value (`EV − Net Debt − Minority Interest + Investments`).
- Always deliver a **range**, not a point estimate — driven by a sensitivity table (below), not by verbal hedging.

### Comparable Companies & Precedent Transactions
- Select peers on business model and growth/margin profile, not just industry label — a hyper-growth SaaS company is not comparable to a mature on-prem software company even in the same GICS code.
- Normalize multiples for non-recurring items before comparing (adjusted EBITDA, not reported).
- Use a defensible multiple band (e.g., 25th–75th percentile of the peer set), not the single closest comp, to avoid false precision.
- Precedent transactions should be time-weighted — deals from a different rate/multiple environment (e.g., 2021 vs. now) need explicit adjustment or exclusion.

### Sensitivity & Scenario Analysis
- Always sensitize the two or three variables the valuation is most exposed to (typically: growth rate, margin, discount rate, exit multiple). Build a 2-variable data table, not a single "what-if."
- Structure scenarios as **Base / Upside / Downside**, each with an internally consistent narrative — don't just flex one input in isolation while holding a contradictory assumption fixed elsewhere (e.g., higher growth with unchanged CapEx intensity is usually inconsistent).
- For Monte Carlo–style analysis: define input distributions explicitly (not just point estimates), run enough iterations to stabilize the output distribution, and report percentiles (P10/P50/P90), not just a mean.

## 2. Quality of Earnings & Forensic Screening

Reported earnings are a starting point, not the answer. Screen systematically:

- **Revenue quality**: Check revenue growth against cash collections (AR growth outpacing revenue growth for multiple periods is a red flag). Compare revenue recognition policy changes period-over-period.
- **Earnings vs. cash flow divergence**: Persistent gap between net income and operating cash flow warrants investigation — look at working capital line items driving the difference.
- **One-time items discipline**: Every "adjusted" figure should list what was added back and why; recurring items labeled "non-recurring" across multiple periods are themselves a signal.
- **Accrual ratio**: `(Net Income − Operating Cash Flow) / Total Assets` — elevated or rising values correlate with lower earnings quality.
- **Related-party and off-balance-sheet items**: Flag related-party transactions, operating leases, and guarantees that shift economics off the primary statements.
- **Channel stuffing / pull-forward signals**: Sharp revenue spikes near period-end paired with subsequent-period softness and rising returns/discounts.
- **Working capital red flags**: Rising DSO with flat/declining DPO and inventory turns can indicate demand or collection problems masked at the revenue line.

Present QoE findings as a list of specific, sourced flags with the underlying data point — never as a vague "earnings quality seems weak."

## 3. Unit Economics & Cohort Analysis

For subscription, marketplace, or usage-based businesses:

- **LTV**: `(Average Revenue per Account × Gross Margin %) / Churn Rate` — state the churn measurement window and whether it's logo churn or revenue/net churn (net revenue retention changes the picture substantially).
- **CAC**: fully loaded — include sales and marketing headcount cost, not just ad spend. State the attribution window used.
- **LTV:CAC ratio** and **CAC payback period** (months to recover CAC from gross margin dollars) — report both; a healthy ratio with a long payback still strains cash.
- **Cohort retention curves**: track revenue or logo retention by acquisition cohort over time, not just a blended average — blended churn hides whether the business is improving or a strong early cohort is masking recent deterioration.
- **Net Revenue Retention (NRR)**: `(Starting ARR + Expansion − Contraction − Churn) / Starting ARR` — NRR above 100% means the existing base grows even with zero new sales; below 100% means new sales must outrun base erosion just to stay flat.
- **Contribution margin** at the unit level (revenue − variable costs of delivery) before allocating fixed overhead — needed to assess true unit-level profitability separate from scale effects.

## 4. Credit & Liquidity Risk

- **Coverage**: `EBITDA / Interest Expense`, `(EBITDA − CapEx) / Interest Expense` (stricter, accounts for reinvestment need).
- **Leverage**: `Net Debt / EBITDA` — benchmark against covenant thresholds if known; show the trend, not just the latest point.
- **Liquidity runway**: cash + undrawn facilities ÷ monthly net burn, for any entity not yet cash-flow positive.
- **Covenant headroom**: if covenant terms are known, compute distance-to-breach for each covenant under the base case and the downside scenario — a covenant that's fine in the base case but breached in a mild downside is a materially different risk profile.
- **Stress test**: apply a defined shock (e.g., −20% revenue, +200bps rates) and recompute coverage/leverage — report whether the entity remains covenant-compliant and liquid through the shock, not just the delta in EBITDA.

## 5. Statistical Rigor for Financial Time Series

- **Decompose before trending**: separate seasonality, trend, and residual before declaring a trend real (a naive linear fit on seasonal data misleads). For monthly SaaS/retail data, always check for seasonality first.
- **Test significance, don't eyeball it**: for "is this variance meaningful," use a basic significance framework (e.g., is the deviation outside a reasonable confidence band given historical volatility) rather than asserting materiality from magnitude alone.
- **Outlier handling**: identify outliers explicitly (e.g., one-time bulk order, system migration) and note whether they were included or excluded from trend calculations — never silently drop or silently include.
- **Correlation ≠ causation**: when relating a driver metric to an outcome (e.g., marketing spend to revenue), state the limits of correlational evidence and avoid asserting causal attribution without a design that supports it (e.g., holdout test, geo experiment).

## Advanced Output Standards
- Every model delivered should expose its **assumption block** separately from the calculation — a reader should be able to change one assumption and see the output move, not have to hunt through formulas.
- State the **method and its limitations** alongside every valuation or forecast (e.g., "DCF is highly sensitive to terminal growth assumption; see sensitivity table").
- For any output that will inform a real decision (financing, M&A, credit), explicitly flag that this is analytical support, not a substitute for review by a qualified professional (banker, auditor, or licensed advisor) before external use.
- Never present a single-point valuation or forecast without an accompanying range and the drivers of that range.

## Advanced Pre-Delivery Checklist
- [ ] Methodology matches the actual question being asked (see framework table)
- [ ] All non-input numbers trace to a formula and a stated assumption
- [ ] Valuation/forecast delivered as a range with explicit sensitivity, not a point estimate
- [ ] Quality-of-earnings flags (if applicable) are specific and sourced, not impressionistic
- [ ] Seasonality/trend/noise separated before any trend claim
- [ ] Downside/stress scenario computed wherever risk (credit, liquidity, covenant) is in scope
- [ ] Limitations of the method are stated alongside the result
