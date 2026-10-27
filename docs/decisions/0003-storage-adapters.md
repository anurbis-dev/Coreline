# ADR-0003: File storage behind adapters

- Status: accepted
- Date: 2026-10-27

## Context

Studios already keep project files in different places, including corporate Google Drive. The system needs to work with several storages without changing the data model. Browsers need streaming-friendly storage for web versions of media.

## Decision

All file access goes through a storage adapter interface. Adapters: server disk, S3-compatible (MinIO or any cloud), Google Drive, Dropbox, MEGA, others later. The admin panel connects a storage (authorization, root folder, connection check) and assigns it to a project or file type. The database stores references and path templates only.

MVP ships server disk and Google Drive. Web versions served to browsers live on server disk or S3; cloud drives hold working files and originals through the desktop agent's local sync.

## Consequences

- Switching storage does not break data.
- Each cloud adapter has its own API quotas and limits; these are checked per adapter when it is built.
