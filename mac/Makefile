# Shephrd macOS app. `make run` builds the bundle and opens it in demo mode.
.PHONY: build app run run-live clean

build:
	swift build

app:
	./scripts/bundle.sh

run: app
	open build/Shephrd.app --args --demo

run-live: app
	open build/Shephrd.app

clean:
	rm -rf .build build
