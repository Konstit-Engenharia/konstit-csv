# Pollock fixtures

These CSV files are unmodified copies from [Pollock at `bd2a646`](https://github.com/HPI-Information-Systems/Pollock/tree/bd2a646f4cf55d2bd4e76df511c9c9f675ae7bcc). The [upstream MIT license](LICENSE) is included.

- `polluted_files/csv/` contains the source table and selected variants covering semicolon and tab delimiters, CR record terminators, a missing final newline, a preamble, an unescaped quote, and rows with too few or too many fields. The valid variants share the gold table in `polluted_files/clean/source.csv` after applying the appropriate parser options.
- The `survey_sample/` pair contains the Greater London Authority's [Public Toilets borough grid](https://data.london.gov.uk/dataset/public-toilets-2l8k5) and Pollock's cleaned copy. Contains public sector information licensed under the [Open Government Licence v2.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/2/).
