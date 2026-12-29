Put .hmod files here to convert them.

  node dist\cpkg-installer.cjs convert

converts every .hmod in this folder; the package folders, .cpkg files and
reports go to the packages folder next to it. To convert just one:

  node dist\cpkg-installer.cjs convert hmods\my_mod.hmod
