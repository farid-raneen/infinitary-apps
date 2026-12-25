# Gemini Enterprise settings on an Antigravity account

A view asks the new `inf:accounts:antigravity-enterprise` request to save or, with null, remove Gemini Enterprise / Google Cloud settings (`authMode`, `project`, `location`, `credentialsPath`, `profileHome`, `profile`, `workDir`, `command`) on one of the home's own Antigravity accounts, letting that Enterprise account also run the first mate while consumer personal Antigravity sign-ins stay crewmates only.
An account's view gains an optional `antigravityEnterprise` object with those fields.
An older view ignores the new field and offers no Gemini Enterprise sheet; an older home answers the new request as an unknown request, which the view shows as its save failing.
