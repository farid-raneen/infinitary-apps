# Strict role restrictions on an account

A view asks the new `inf:accounts:allowed-roles` request to restrict one of the home's own accounts to first mate only (`["firstmate"]`), crewmates only (`["crewmate"]`), or both roles (`null`).
An account's view gains an optional `allowedRoles` array naming the permitted roles (`firstmate`, `crewmate`).
An older view ignores `allowedRoles` and offers no role restriction menu items; an older home answers the new request as an unknown request, which the view shows as its save failing.
