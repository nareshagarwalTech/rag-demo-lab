# Acme finance tables (invented)

`forecast.csv` is loaded into `finance.forecast` at startup. Acme is fictional and every figure is made up.
Rows for 2026 Q4 are actuals; 2027 rows are the forecast. Only the `finance_reader` database role may read
the table; the SQL tool switches to it when the persona carries the `finance` group, and otherwise runs
as `lab_reader`, which Postgres refuses.
