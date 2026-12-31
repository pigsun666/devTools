# DevTools Workbench

## Platform

Windows and macOS desktop.

## Stack

Rust, Tauri, React and TypeScript. Electron supports the standalone migration assistant and legacy builds.

## Users

Developers and operators inspecting local, internal and production services.

## Product Purpose

Connect to PostgreSQL, Redis and Kafka from one local workspace. Preserve saved connections securely across restarts.

## Operating Context

Dense interactive data, multiple open sessions, frequent keyboard use and operations with visible progress and cancellation.

## Capabilities and Constraints

Local encrypted connection storage follows the operating-system account. Kafka message inspection includes Avro and Protobuf. Production sessions open with the write controls locked.

## Product Principles

Use predictable navigation and leave more workspace for the editor, data grid and object details. Surface the target connection and state before writes. Preserve the input when operations fail.

## Accessibility & Inclusion

Use labeled inputs, visible focus, accessible names for compact controls and keyboard-accessible tabs and split panes. State uses text as well as color.
