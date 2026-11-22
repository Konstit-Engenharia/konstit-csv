# Pollock fixtures

These CSV files are unmodified copies from [Pollock at `bd2a646`](https://github.com/HPI-Information-Systems/Pollock/tree/bd2a646f4cf55d2bd4e76df511c9c9f675ae7bcc). The [upstream MIT license](LICENSE) is included.

- `polluted_files/csv/` contains the source table and variants covering semicolon and tab delimiters, CR record terminators, final newlines, preambles, minimal tables, malformed quotes, and uneven record widths. Tests use `polluted_files/clean/source.csv` for the full table and use its leading records as the reference for the header-only and single-data-row inputs. The extra final newline adds a blank record in permissive mode.
- `survey_sample/` includes `Resultsgk06.datInfos.csv` and its cleaned copy for a quoted multiline field in an uneven semicolon table. The UTF-8 `fr_RG65_pageid.csv` has identical input and reference files upstream, so one copy serves both roles.
- The Greater London Authority's [Public Toilets borough grid](https://data.london.gov.uk/dataset/public-toilets-2l8k5) and Pollock's cleaned copy contain public sector information licensed under the [Open Government Licence v2.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/2/).
