# ChangeGate privacy policy

ChangeGate is an Atlassian Forge app for Jira, built as an entry for the Codegeist 2026 hackathon by an independent developer.

## What ChangeGate stores

All data is stored inside Atlassian's Forge platform for the Jira site the app is installed on. ChangeGate runs no servers of its own and sends no data to any third party.

- **Infrastructure inventory** reported by your own ChangeGate agent: names, versions and settings of your servers, virtual machines and Kubernetes workloads.
- **Change requests**: which asset is being updated, the versions involved, the risk assessment, the approval decision and the execution log.
- **Atlassian account IDs** of the people who propose and approve or reject a change, to keep an audit trail. ChangeGate does not store names, email addresses or any other profile data.
- **The agent signing secret**, kept in Forge's encrypted secret storage.

ChangeGate also writes to Jira itself: it creates the change request issues and adds comments with approvals and results. Those are ordinary Jira issues and comments under your site's own data policies.

## How the data is used

Only to run ChangeGate on your site: to show your fleet, to create and track change requests, and to hand approved changes to your agent. Nothing is used for analytics, advertising or any other purpose.

## Retention and deletion

Data is kept until it is replaced by a newer agent report or the app is uninstalled. After ChangeGate is uninstalled, Atlassian's Forge platform deletes its stored data, as it does for every Forge app. Jira issues and comments it created stay in Jira until you delete them.

## Contact

Questions and requests: open an issue at https://github.com/igorbnd/changegate/issues
