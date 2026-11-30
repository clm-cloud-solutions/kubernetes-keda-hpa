# Atajos del laboratorio. Cada objetivo llama a `node scripts/lab.mjs`;
# lo mismo se consigue con `npm run <objetivo>`.
#
# Argumentos extra en ARGS:
#   make infra-up ARGS=--yes
#   make check ARGS="--minutes 30"
#   make report ARGS="hpa-20261130-143451 keda-20261130-150032"

LAB  := node scripts/lab.mjs
ARGS ?=

.PHONY: help preflight infra-up platform app agent smoke check calibrate \
        run-hpa run-keda render-hpa render-keda report report-serie \
        status clean diagrams infra-down test

help:
	@$(LAB) help

preflight infra-up platform app agent smoke check calibrate report status clean diagrams infra-down:
	@$(LAB) $@ $(ARGS)

run-hpa:
	@$(LAB) run hpa $(ARGS)

run-keda:
	@$(LAB) run keda $(ARGS)

render-hpa:
	@$(LAB) render hpa

render-keda:
	@$(LAB) render keda

report-serie:
	@$(LAB) report serie $(ARGS)

test:
	@npm test
