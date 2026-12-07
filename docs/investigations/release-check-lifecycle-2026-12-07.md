# Release-check lifecycle completion

Production issue `96d93fd38a50a51f`, event 8029, retained a PWA focus-triggered
transport rejection after the application and proxy completed HTTP 200. A new
homepage request began immediately before the old page rejected. This is consistent
with navigation interruption but does not prove the historical network cause.

The concrete package gap was silent cancellation of an in-flight check or queued
retry on cleanup, and silent retry replacement on another lifecycle trigger.
Version 0.18.0 records bounded cancelled, deferred and superseded outcomes with
phase, event time and cause. Pagehide pauses work synchronously; pageshow resumes
with prior-check correlation. An ignored abort or late response cannot settle an
obsolete attempt twice or overwrite the replacement check. Hidden/offline retries
are deferred rather than falsely described as exhausted. Existing transient
retries, deadlines, permanent-error reporting and quiet successful polls remain.

Validation: all 59 package tests (171 assertions), native typechecking, build and
public changelog contract checks passed. Added tests cover queued-retry teardown,
in-flight ignored abort, late results, foreground supersession, hidden deferral,
back/forward cache restoration, repeated cleanup and a throwing diagnostic consumer.
Dealroom's actual Chromium navigation test checks terminal delivery with Beacon
registered first and routes captured envelopes through the real server validator.

Consumers must accept the expanded diagnostic outcomes/trigger and use an
unload-safe transport for terminal events. Browser process termination can still
prevent delivery; absence of a terminal event is not proof of recovery. No generic
network warnings or specific browser families are suppressed by this repair.
